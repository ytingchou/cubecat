package io.cubecat.example;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;

/**
 * Extract job API. In k8s the browser reaches this BFF either via an
 * ingress path (recommended) or via the Next.js streaming proxy
 * route; cluster-internal DNS is never browser-visible.
 * See docs/arrow-k8s.md.
 */
@RestController
@RequestMapping("/api/queries")
public class QueryController {
  private final QueryJobService jobs;

  public QueryController(QueryJobService jobs) {
    this.jobs = jobs;
  }

  @PostMapping
  public ResponseEntity<Map<String, String>> submit(
      @RequestBody(required = false) QueryParams params) {
    QueryJobService.JobView job = jobs.submit(
        params == null
            ? new QueryParams(null, null, null, null, null, null)
            : params);
    return ResponseEntity.accepted().body(Map.of("jobId", job.jobId()));
  }

  @GetMapping("/{jobId}")
  public ResponseEntity<QueryJobService.JobView> status(
      @PathVariable String jobId) {
    QueryJobService.JobView view = jobs.status(jobId);
    return view == null
        ? ResponseEntity.notFound().build()
        : ResponseEntity.ok(view);
  }

  /**
   * NDJSON result. ?columns=REGION,PRICE subsets to those columns
   * (projection pushdown: fetch dimensions + common measures first,
   * late-fetch the rest and mergeColumns() client-side). Names are
   * whitelist-validated against the extract schema, never SQL.
   */
  @GetMapping(value = "/{jobId}/result", produces = "application/x-ndjson")
  public ResponseEntity<StreamingResponseBody> result(
      @PathVariable String jobId,
      @RequestParam(required = false) String columns) {
    if (!jobs.exists(jobId)) {
      return ResponseEntity.notFound().build();
    }
    List<String> projection;
    try {
      projection = jobs.projection(jobId, columns);
    } catch (IllegalArgumentException e) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, e.getMessage());
    }
    Path file = jobs.resultFile(jobId, projection);
    if (file == null) {
      return ResponseEntity.status(HttpStatus.CONFLICT).build();
    }
    QueryJobService.JobView view = jobs.status(jobId);
    StreamingResponseBody body = out -> Files.copy(file, out);
    return ResponseEntity.ok()
        .contentType(MediaType.parseMediaType("application/x-ndjson"))
        .header(HttpHeaders.CONTENT_DISPOSITION,
            "attachment; filename=\"extract-" + jobId + ".ndjson\"")
        .header("X-Row-Count", String.valueOf(view.rows()))
        .header("X-Cached", String.valueOf(view.cached()))
        .header("X-Columns", projection == null
            ? String.join(",", jobs.columnNames(jobId))
            : String.join(",", projection))
        .body(body);
  }

  /**
   * Same extract as an Arrow IPC stream: dictionary-encoded text
   * dimensions, Decimal128 for NUMBER(20)/(20,6). The frontend reads
   * it with @cubecat/arrow (fromArrowIPC, which registers an LZ4
   * decoder — apache-arrow JS ships none). Compression is Arrow IPC
   * LZ4_FRAME by default (cubecat.arrow.compression); override per
   * request with ?compress=lz4|none. Batch size is
   * cubecat.arrow.batch-size (default 65536). See docs/arrow-k8s.md
   * for the measured size/parse comparison.
   */
  @GetMapping(value = "/{jobId}/arrow",
      produces = "application/vnd.apache.arrow.stream")
  public ResponseEntity<StreamingResponseBody> arrow(
      @PathVariable String jobId,
      @RequestParam(required = false) String compress,
      @RequestParam(required = false) String columns) {
    if (!jobs.exists(jobId)) {
      return ResponseEntity.notFound().build();
    }
    boolean compressLz4;
    if (compress == null) {
      compressLz4 = jobs.arrowCompressDefault();
    } else if (compress.equalsIgnoreCase("lz4")) {
      compressLz4 = true;
    } else if (compress.equalsIgnoreCase("none")) {
      compressLz4 = false;
    } else {
      return ResponseEntity.badRequest().build();
    }
    List<String> projection;
    try {
      projection = jobs.projection(jobId, columns);
    } catch (IllegalArgumentException e) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, e.getMessage());
    }
    Path file = jobs.arrowFile(jobId, compressLz4, projection);
    if (file == null) {
      return ResponseEntity.status(HttpStatus.CONFLICT).build();
    }
    QueryJobService.JobView view = jobs.status(jobId);
    StreamingResponseBody body = out -> Files.copy(file, out);
    return ResponseEntity.ok()
        .contentType(MediaType.parseMediaType(
            "application/vnd.apache.arrow.stream"))
        .header(HttpHeaders.CONTENT_DISPOSITION,
            "attachment; filename=\"extract-" + jobId + ".arrow\"")
        .header("X-Row-Count", String.valueOf(view.rows()))
        .header("X-Cached", String.valueOf(view.cached()))
        .header("X-Arrow-Compression", compressLz4 ? "lz4" : "none")
        .header("X-Arrow-Batch-Size", String.valueOf(jobs.arrowBatchSize()))
        .header("X-Columns", projection == null
            ? String.join(",", jobs.columnNames(jobId))
            : String.join(",", projection))
        .body(body);
  }
}
