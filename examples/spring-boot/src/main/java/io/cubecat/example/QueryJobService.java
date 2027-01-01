package io.cubecat.example;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/**
 * Async extract jobs.
 *
 * A complex Oracle query can take ~4 minutes, so it never runs inside
 * an HTTP request: submit returns a job id, a bounded executor runs
 * the SQL, the JDBC cursor streams into an NDJSON result file, and
 * identical parameters hit the result cache instead of re-running.
 */
@Service
public class QueryJobService {
  private static final Logger log = LoggerFactory.getLogger(QueryJobService.class);

  /**
   * Representative complex extract: CTE + join back to a per-region
   * aggregate. Every parameter is bound, never concatenated.
   * In production this is the real CTE+join SQL.
   */
  static final String EXTRACT_SQL = """
      WITH filtered AS (
        SELECT * FROM ORDER_LINES
        WHERE TXN_MONTH BETWEEN ? AND ?
          AND (? IS NULL OR REGION = ?)
          AND (? IS NULL OR CHANNEL = ?)
          AND (? IS NULL OR PRODUCT_LINE = ?)
          AND QTY >= ?
      ),
      region_totals AS (
        SELECT REGION, SUM(PRICE) AS REGION_TOTAL_PRICE, COUNT(*) AS REGION_ROWS
        FROM filtered
        GROUP BY REGION
      )
      SELECT f.*, r.REGION_TOTAL_PRICE, r.REGION_ROWS
      FROM filtered f
      JOIN region_totals r ON r.REGION = f.REGION
      ORDER BY f.TXN_MONTH, f.REGION, f.PRODUCT_LINE
      """;

  public enum Status { RUNNING, DONE, FAILED }

  public record JobView(String jobId, Status status, long rows,
                        long elapsedMs, boolean cached, String error) {}

  private static final class Job {
    final String id;
    final long startedAt = System.currentTimeMillis();
    volatile Status status = Status.RUNNING;
    volatile long rows;
    volatile long elapsedMs;
    volatile boolean cached;
    volatile String error;
    volatile Path resultFile;
    volatile Path arrowFile;
    volatile Path arrowLz4File;
    // Retained so Arrow variants (lz4 / uncompressed) can be written
    // lazily on first request instead of paying both at job time.
    // Dictionaries are dimension members only — small by construction.
    volatile List<ArrowExtractWriter.Column> columns;
    volatile Map<String, Map<String, Integer>> dictionaries;
    volatile String hash;

    Job(String id) { this.id = id; }

    JobView view() {
      long elapsed = status == Status.RUNNING
          ? System.currentTimeMillis() - startedAt
          : elapsedMs;
      return new JobView(id, status, rows, elapsed, cached, error);
    }
  }

  private record CachedResult(Path file, Path arrowFile, Path arrowLz4File,
                              long rows,
                              List<ArrowExtractWriter.Column> columns,
                              Map<String, Map<String, Integer>> dictionaries,
                              String hash) {}

  private record ExtractOutcome(long rows, List<ArrowExtractWriter.Column> columns,
                                Map<String, Map<String, Integer>> dictionaries) {}

  private final DataSource dataSource;
  private final Executor executor;
  private final ObjectMapper mapper = new ObjectMapper();
  private final Map<String, Job> jobs = new ConcurrentHashMap<>();
  private final Map<String, CachedResult> cache = new ConcurrentHashMap<>();
  private final Path cacheDir;
  private final int timeoutSeconds;
  private final int fetchSize;
  private final int arrowBatchSize;
  private final boolean arrowCompressDefault;

  public QueryJobService(
      DataSource dataSource,
      @Qualifier("queryExecutor") Executor executor,
      @Value("${cubecat.query.cache-dir}") String cacheDir,
      @Value("${cubecat.query.timeout-seconds:300}") int timeoutSeconds,
      @Value("${cubecat.query.fetch-size:1000}") int fetchSize,
      @Value("${cubecat.arrow.batch-size:65536}") int arrowBatchSize,
      @Value("${cubecat.arrow.compression:lz4}") String arrowCompression)
      throws Exception {
    this.dataSource = dataSource;
    this.executor = executor;
    this.cacheDir = Path.of(cacheDir);
    this.timeoutSeconds = timeoutSeconds;
    this.fetchSize = fetchSize;
    this.arrowBatchSize = arrowBatchSize;
    this.arrowCompressDefault = !"none".equalsIgnoreCase(arrowCompression);
    Files.createDirectories(this.cacheDir);
  }

  public JobView submit(QueryParams params) {
    QueryParams normalized = params.normalized();
    String hash = sha256(normalized.canonical());
    Job job = new Job(UUID.randomUUID().toString());
    jobs.put(job.id, job);

    CachedResult cached = cache.get(hash);
    if (cached != null && Files.exists(cached.file())) {
      job.status = Status.DONE;
      job.cached = true;
      job.rows = cached.rows();
      job.elapsedMs = 0;
      job.resultFile = cached.file();
      job.arrowFile = cached.arrowFile();
      job.arrowLz4File = cached.arrowLz4File();
      job.columns = cached.columns();
      job.dictionaries = cached.dictionaries();
      job.hash = cached.hash();
      log.info("Job {} cache hit ({} rows)", job.id, cached.rows());
      return job.view();
    }

    executor.execute(() -> run(job, normalized, hash));
    return job.view();
  }

  public JobView status(String jobId) {
    Job job = jobs.get(jobId);
    return job == null ? null : job.view();
  }

  /** Result file for a DONE job, or null if unknown/not finished. */
  public Path resultFile(String jobId) {
    Job job = jobs.get(jobId);
    return job != null && job.status == Status.DONE ? job.resultFile : null;
  }

  /** Arrow IPC result file for a DONE job, or null. */
  public Path arrowFile(String jobId) {
    return arrowFile(jobId, arrowCompressDefault);
  }

  /**
   * Arrow IPC file in the requested compression, written lazily on
   * first request and cached beside the NDJSON result. Returns null
   * for unknown/unfinished jobs.
   */
  public Path arrowFile(String jobId, boolean compressLz4) {
    Job job = jobs.get(jobId);
    if (job == null || job.status != Status.DONE) {
      return null;
    }
    Path existing = compressLz4 ? job.arrowLz4File : job.arrowFile;
    if (existing != null && Files.exists(existing)) {
      return existing;
    }
    synchronized (job) {
      existing = compressLz4 ? job.arrowLz4File : job.arrowFile;
      if (existing != null && Files.exists(existing)) {
        return existing;
      }
      try {
        Path target = cacheDir.resolve(
            job.hash + (compressLz4 ? ".arrow.lz4" : ".arrow"));
        if (!Files.exists(target)) {
          Path tmp = cacheDir.resolve(
              "extract-" + job.id + (compressLz4 ? ".arrow.lz4.tmp" : ".arrow.tmp"));
          ArrowExtractWriter.write(job.resultFile, tmp,
              job.columns, job.dictionaries,
              new ArrowExtractWriter.Options(arrowBatchSize, compressLz4));
          Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
        }
        if (compressLz4) {
          job.arrowLz4File = target;
        } else {
          job.arrowFile = target;
        }
        return target;
      } catch (Exception e) {
        throw new IllegalStateException("Arrow write failed", e);
      }
    }
  }

  /**
   * Projection pushdown: validate a ?columns=A,B,C request against
   * the extract's own column whitelist (ResultSetMetaData labels).
   * Requested names are never concatenated into SQL — the extract
   * already ran; this only subsets the cached result file. Unknown
   * or empty names are rejected, duplicates deduped, extract order
   * preserved. Returns null for "all columns".
   */
  static List<String> validateColumns(
      String param, List<ArrowExtractWriter.Column> available) {
    if (param == null || param.isBlank()) {
      return null;
    }
    List<String> whitelist = available.stream()
        .map(ArrowExtractWriter.Column::name).toList();
    List<String> requested = new ArrayList<>();
    for (String raw : param.split(",")) {
      String name = raw.trim();
      if (name.isEmpty()) {
        continue;
      }
      if (!whitelist.contains(name)) {
        throw new IllegalArgumentException(
            "Unknown column \"" + name + "\". Available: "
                + String.join(", ", whitelist));
      }
      if (!requested.contains(name)) {
        requested.add(name);
      }
    }
    if (requested.isEmpty()) {
      throw new IllegalArgumentException("columns must name at least one column");
    }
    // Extract order, not request order: stable cache keys + schema.
    return whitelist.stream().filter(requested::contains).toList();
  }

  /**
   * Validated projection for a DONE job (null = all columns).
   * Throws IllegalArgumentException on unknown column names.
   */
  public List<String> projection(String jobId, String columnsParam) {
    Job job = doneJob(jobId);
    if (job == null || columnsParam == null || columnsParam.isBlank()) {
      return null;
    }
    return validateColumns(columnsParam, job.columns);
  }

  /** Column names of a DONE job's extract, or null. */
  public List<String> columnNames(String jobId) {
    Job job = jobs.get(jobId);
    if (job == null || job.status != Status.DONE || job.columns == null) {
      return null;
    }
    return job.columns.stream().map(ArrowExtractWriter.Column::name).toList();
  }

  private Job doneJob(String jobId) {
    Job job = jobs.get(jobId);
    return job != null && job.status == Status.DONE ? job : null;
  }

  private String projectionSuffix(List<String> columns) {
    return ".cols-" + sha256(String.join(",", columns)).substring(0, 16);
  }

  /**
   * NDJSON result subset to `columns` (projection pushdown), written
   * lazily from the cached full result and cached beside it. The
   * expensive SQL never re-runs for a column subset.
   */
  public Path resultFile(String jobId, List<String> columns) {
    Job job = doneJob(jobId);
    if (job == null) {
      return null;
    }
    if (columns == null || columns.size() == job.columns.size()) {
      return job.resultFile;
    }
    Path target = cacheDir.resolve(job.hash + projectionSuffix(columns) + ".ndjson");
    if (Files.exists(target)) {
      return target;
    }
    synchronized (job) {
      if (Files.exists(target)) {
        return target;
      }
      try {
        Path tmp = cacheDir.resolve("extract-" + job.id + ".cols.tmp");
        try (BufferedReader reader = Files.newBufferedReader(
                 job.resultFile, StandardCharsets.UTF_8);
             BufferedWriter writer = Files.newBufferedWriter(
                 tmp, StandardCharsets.UTF_8)) {
          String line;
          while ((line = reader.readLine()) != null) {
            JsonNode row = mapper.readTree(line);
            ObjectNode subset = mapper.createObjectNode();
            for (String column : columns) {
              subset.set(column, row.get(column));
            }
            writer.write(mapper.writeValueAsString(subset));
            writer.newLine();
          }
        }
        Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
        return target;
      } catch (Exception e) {
        throw new IllegalStateException("Projection write failed", e);
      }
    }
  }

  /** Arrow result subset to `columns`; see resultFile(jobId, columns). */
  public Path arrowFile(String jobId, boolean compressLz4, List<String> columns) {
    Job job = doneJob(jobId);
    if (job == null) {
      return null;
    }
    if (columns == null || columns.size() == job.columns.size()) {
      return arrowFile(jobId, compressLz4);
    }
    Path target = cacheDir.resolve(job.hash + projectionSuffix(columns)
        + (compressLz4 ? ".arrow.lz4" : ".arrow"));
    if (Files.exists(target)) {
      return target;
    }
    synchronized (job) {
      if (Files.exists(target)) {
        return target;
      }
      try {
        List<ArrowExtractWriter.Column> subset = job.columns.stream()
            .filter(c -> columns.contains(c.name())).toList();
        Map<String, Map<String, Integer>> dictionaries = new HashMap<>();
        for (String column : columns) {
          Map<String, Integer> dictionary = job.dictionaries.get(column);
          if (dictionary != null) {
            dictionaries.put(column, dictionary);
          }
        }
        Path tmp = cacheDir.resolve("extract-" + job.id + ".cols.arrow.tmp");
        ArrowExtractWriter.write(job.resultFile, tmp, subset, dictionaries,
            new ArrowExtractWriter.Options(arrowBatchSize, compressLz4));
        Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
        return target;
      } catch (Exception e) {
        throw new IllegalStateException("Arrow projection write failed", e);
      }
    }
  }

  public boolean arrowCompressDefault() {
    return arrowCompressDefault;
  }

  public int arrowBatchSize() {
    return arrowBatchSize;
  }

  public boolean exists(String jobId) {
    return jobs.containsKey(jobId);
  }

  private void run(Job job, QueryParams params, String hash) {
    Path tmp = cacheDir.resolve("extract-" + job.id + ".tmp");
    Path arrowTmp = cacheDir.resolve("extract-" + job.id + ".arrow.tmp");
    try {
      ExtractOutcome outcome = executeExtract(params, tmp);
      long rows = outcome.rows();
      Path target = cacheDir.resolve(hash + ".ndjson");
      Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
      // Second pass over the local result file: dictionary-encoded
      // Arrow needs complete dictionaries (see ArrowExtractWriter).
      // Production may write only the format it serves.
      ArrowExtractWriter.write(target, arrowTmp,
          outcome.columns(), outcome.dictionaries(),
          new ArrowExtractWriter.Options(arrowBatchSize, arrowCompressDefault));
      Path arrowTarget = cacheDir.resolve(
          hash + (arrowCompressDefault ? ".arrow.lz4" : ".arrow"));
      Files.move(arrowTmp, arrowTarget, StandardCopyOption.REPLACE_EXISTING);
      job.columns = outcome.columns();
      job.dictionaries = outcome.dictionaries();
      job.hash = hash;
      cache.put(hash, new CachedResult(target,
          arrowCompressDefault ? null : arrowTarget,
          arrowCompressDefault ? arrowTarget : null,
          rows, outcome.columns(), outcome.dictionaries(), hash));
      job.rows = rows;
      job.resultFile = target;
      if (arrowCompressDefault) {
        job.arrowLz4File = arrowTarget;
      } else {
        job.arrowFile = arrowTarget;
      }
      job.elapsedMs = System.currentTimeMillis() - job.startedAt;
      job.status = Status.DONE;
      log.info("Job {} done: {} rows in {} ms", job.id, rows, job.elapsedMs);
    } catch (Throwable e) {
      // Throwable, not Exception: Arrow allocator init failures are
      // Errors and must fail the job, not kill the executor thread
      // leaving the job RUNNING forever.
      job.error = String.valueOf(e.getMessage());
      job.elapsedMs = System.currentTimeMillis() - job.startedAt;
      job.status = Status.FAILED;
      log.error("Job {} failed", job.id, e);
      try { Files.deleteIfExists(tmp); } catch (Exception ignored) {}
      try { Files.deleteIfExists(arrowTmp); } catch (Exception ignored) {}
    }
  }

  /** Stream the JDBC cursor into an NDJSON file; O(fetchSize) heap. */
  private ExtractOutcome executeExtract(QueryParams params, Path tmp) throws Exception {
    long rows = 0;
    try (Connection conn = dataSource.getConnection();
         PreparedStatement ps = conn.prepareStatement(EXTRACT_SQL)) {
      ps.setFetchSize(fetchSize);
      ps.setQueryTimeout(timeoutSeconds);
      int i = 1;
      ps.setString(i++, params.monthFrom());
      ps.setString(i++, params.monthTo());
      ps.setString(i++, params.region());
      ps.setString(i++, params.region());
      ps.setString(i++, params.channel());
      ps.setString(i++, params.channel());
      ps.setString(i++, params.productLine());
      ps.setString(i++, params.productLine());
      ps.setInt(i, params.minQty());

      try (ResultSet rs = ps.executeQuery();
           BufferedWriter writer = Files.newBufferedWriter(tmp, StandardCharsets.UTF_8)) {
        ResultSetMetaData meta = rs.getMetaData();
        int columns = meta.getColumnCount();
        String[] names = new String[columns];
        List<ArrowExtractWriter.Column> descriptors = new ArrayList<>();
        Map<String, Map<String, Integer>> dictionaries = new HashMap<>();
        for (int c = 1; c <= columns; c++) {
          names[c - 1] = meta.getColumnLabel(c);
          ArrowExtractWriter.Column descriptor = new ArrowExtractWriter.Column(
              names[c - 1], meta.getColumnType(c),
              meta.getPrecision(c), meta.getScale(c));
          descriptors.add(descriptor);
          if (descriptor.isText()) {
            dictionaries.put(descriptor.name(), new LinkedHashMap<>());
          }
        }
        while (rs.next()) {
          Map<String, Object> row = new LinkedHashMap<>();
          for (int c = 1; c <= columns; c++) {
            Object value = rs.getObject(c);
            // NUMBER(20)/NUMBER(20,6): BigDecimal as JSON string so
            // precision survives; never doubleValue().
            if (value instanceof BigDecimal decimal) {
              row.put(names[c - 1], decimal.toPlainString());
            } else if (value instanceof java.sql.Date date) {
              row.put(names[c - 1], date.toLocalDate().toString());
            } else {
              row.put(names[c - 1], value);
              // Collect the Arrow dictionary in the same pass.
              Map<String, Integer> dictionary = dictionaries.get(names[c - 1]);
              if (dictionary != null && value != null) {
                dictionary.computeIfAbsent(
                    String.valueOf(value), k -> dictionary.size());
              }
            }
          }
          writer.write(mapper.writeValueAsString(row));
          writer.newLine();
          rows++;
        }
        return new ExtractOutcome(rows, descriptors, dictionaries);
      }
    }
  }

  private static String sha256(String text) {
    try {
      byte[] digest = MessageDigest.getInstance("SHA-256")
          .digest(text.getBytes(StandardCharsets.UTF_8));
      return HexFormat.of().formatHex(digest);
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }
}
