package io.cubecat.example;

import java.nio.file.Files;
import java.nio.file.Path;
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
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;

/**
 * Extract job API. The browser (Next.js client) talks to Spring Boot
 * directly; Next.js never relays the payload.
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

  @GetMapping(value = "/{jobId}/result", produces = "application/x-ndjson")
  public ResponseEntity<StreamingResponseBody> result(
      @PathVariable String jobId) {
    if (!jobs.exists(jobId)) {
      return ResponseEntity.notFound().build();
    }
    Path file = jobs.resultFile(jobId);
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
        .body(body);
  }
}
