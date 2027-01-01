package io.cubecat.example;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.BufferedReader;
import java.io.OutputStream;
import java.nio.channels.Channels;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Date;
import java.sql.Types;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.apache.arrow.compression.CommonsCompressionFactory;
import org.apache.arrow.memory.RootAllocator;
import org.apache.arrow.vector.compression.CompressionUtil;
import org.apache.arrow.vector.compression.NoCompressionCodec;
import org.apache.arrow.vector.ipc.message.IpcOption;
import org.apache.arrow.vector.BigIntVector;
import org.apache.arrow.vector.DateDayVector;
import org.apache.arrow.vector.DecimalVector;
import org.apache.arrow.vector.FieldVector;
import org.apache.arrow.vector.IntVector;
import org.apache.arrow.vector.VarCharVector;
import org.apache.arrow.vector.VectorSchemaRoot;
import org.apache.arrow.vector.dictionary.Dictionary;
import org.apache.arrow.vector.dictionary.DictionaryProvider;
import org.apache.arrow.vector.ipc.ArrowStreamWriter;
import org.apache.arrow.vector.types.DateUnit;
import org.apache.arrow.vector.types.pojo.ArrowType;
import org.apache.arrow.vector.types.pojo.DictionaryEncoding;
import org.apache.arrow.vector.types.pojo.Field;
import org.apache.arrow.vector.types.pojo.FieldType;
import org.apache.arrow.vector.types.pojo.Schema;

/**
 * Writes a completed extract as an Apache Arrow IPC stream.
 *
 * Type mapping (Oracle → Arrow):
 *   VARCHAR dimension   → Dictionary-encoded Utf8 (Int32 codes)
 *   NUMBER(20)          → Decimal128(20, 0)
 *   NUMBER(20,6)        → Decimal128(20, 6) — exact, no string detour
 *   INT                 → Int32
 *   DATE                → DateDay
 *
 * Why a second pass over the NDJSON result file instead of writing
 * Arrow straight from the JDBC cursor? Dictionary-encoded columns
 * need the complete dictionary before the first record batch is
 * written (arrow-java's ArrowStreamWriter emits each dictionary
 * once), but dimension values are only known after scanning the
 * whole result. The job therefore collects dictionaries during the
 * JDBC pass, then this writer re-reads the local result file —
 * cheap disk IO, no second SQL run. Alternatives for production:
 * pre-known dictionaries from reference tables (then JDBC → Arrow
 * in one pass), or plain Utf8 vectors streamed directly.
 *
 * Memory is O(batchSize) off-heap: vectors are allocated from a
 * RootAllocator and reused per batch. Size the pod's direct memory
 * accordingly (-XX:MaxDirectMemorySize), see docs/arrow-k8s.md.
 *
 * Batch size defaults to 65,536 rows: most extracts land in a single
 * record batch, which is the frontend's zero-copy adoption path.
 * Compression is Arrow IPC LZ4_FRAME (per-buffer frames) via
 * arrow-compression's CommonsCompressionFactory; @cubecat/arrow
 * registers an LZ4 decoder because apache-arrow JS ships none.
 */
public final class ArrowExtractWriter {
  static final int DEFAULT_BATCH_SIZE = 65_536;

  /** Writer knobs: rows per record batch + IPC compression. */
  public record Options(int batchSize, boolean compressLz4) {
    public Options {
      if (batchSize <= 0) {
        throw new IllegalArgumentException("batchSize must be positive");
      }
    }

    public static Options defaults() {
      return new Options(DEFAULT_BATCH_SIZE, true);
    }
  }

  /** One result column, from ResultSetMetaData. */
  public record Column(String name, int jdbcType, int precision, int scale) {
    boolean isText() {
      return jdbcType == Types.VARCHAR || jdbcType == Types.CHAR
          || jdbcType == Types.NVARCHAR;
    }

    boolean isDecimal() {
      return jdbcType == Types.DECIMAL || jdbcType == Types.NUMERIC;
    }
  }

  private ArrowExtractWriter() {}

  /**
   * Convert the NDJSON result file to an Arrow IPC stream file.
   *
   * @param dictionaries complete per-text-column dictionaries
   *                     (value → code), collected during the JDBC pass
   * @return rows written
   */
  public static long write(Path ndjson, Path arrowOut, List<Column> columns,
                           Map<String, Map<String, Integer>> dictionaries)
      throws Exception {
    return write(ndjson, arrowOut, columns, dictionaries, Options.defaults());
  }

  public static long write(Path ndjson, Path arrowOut, List<Column> columns,
                           Map<String, Map<String, Integer>> dictionaries,
                           Options options)
      throws Exception {
    ObjectMapper mapper = new ObjectMapper();
    try (RootAllocator allocator = new RootAllocator(Long.MAX_VALUE)) {
      List<Field> fields = new ArrayList<>();
      List<Dictionary> dicts = new ArrayList<>();
      long dictId = 0;
      for (Column column : columns) {
        if (column.isText()) {
          DictionaryEncoding encoding = new DictionaryEncoding(
              dictId++, false, new ArrowType.Int(32, true));
          fields.add(new Field(column.name(),
              new FieldType(true, new ArrowType.Int(32, true), encoding, null),
              null));
          Map<String, Integer> dictionary = dictionaries.get(column.name());
          VarCharVector values = new VarCharVector(
              column.name() + "-dict", allocator);
          values.allocateNew(dictionary.size());
          // Codes were assigned in first-seen order; invert the map.
          String[] byCode = new String[dictionary.size()];
          dictionary.forEach((value, code) -> byCode[code] = value);
          for (int i = 0; i < byCode.length; i++) {
            values.setSafe(i, byCode[i].getBytes(StandardCharsets.UTF_8));
          }
          values.setValueCount(byCode.length);
          dicts.add(new Dictionary(values, encoding));
        } else if (column.isDecimal()) {
          fields.add(new Field(column.name(),
              FieldType.nullable(new ArrowType.Decimal(
                  Math.max(column.precision(), 1), column.scale(), 128)),
              null));
        } else if (column.jdbcType() == Types.DATE) {
          fields.add(new Field(column.name(),
              FieldType.nullable(new ArrowType.Date(DateUnit.DAY)), null));
        } else if (column.jdbcType() == Types.BIGINT) {
          fields.add(new Field(column.name(),
              FieldType.nullable(new ArrowType.Int(64, true)), null));
        } else {
          fields.add(new Field(column.name(),
              FieldType.nullable(new ArrowType.Int(32, true)), null));
        }
      }

      Schema schema = new Schema(fields);
      DictionaryProvider provider =
          new DictionaryProvider.MapDictionaryProvider(
              dicts.toArray(new Dictionary[0]));
      long rows = 0;
      try (VectorSchemaRoot root = VectorSchemaRoot.create(schema, allocator);
           OutputStream out = Files.newOutputStream(arrowOut);
           ArrowStreamWriter writer = new ArrowStreamWriter(
               root, provider, Channels.newChannel(out), IpcOption.DEFAULT,
               options.compressLz4()
                   ? CommonsCompressionFactory.INSTANCE
                   : NoCompressionCodec.Factory.INSTANCE,
               options.compressLz4()
                   ? CompressionUtil.CodecType.LZ4_FRAME
                   : CompressionUtil.CodecType.NO_COMPRESSION);
           BufferedReader reader = Files.newBufferedReader(ndjson, StandardCharsets.UTF_8)) {
        writer.start();
        int inBatch = 0;
        String line;
        while ((line = reader.readLine()) != null) {
          if (line.isBlank()) continue;
          JsonNode row = mapper.readTree(line);
          for (int c = 0; c < columns.size(); c++) {
            setValue(root.getVector(c), columns.get(c), inBatch,
                row.get(columns.get(c).name()), dictionaries);
          }
          inBatch++;
          rows++;
          if (inBatch == options.batchSize()) {
            root.setRowCount(inBatch);
            writer.writeBatch();
            root.clear();
            inBatch = 0;
          }
        }
        if (inBatch > 0) {
          root.setRowCount(inBatch);
          writer.writeBatch();
        }
        writer.end();
      } finally {
        for (Dictionary dict : dicts) {
          dict.getVector().close();
        }
      }
      return rows;
    }
  }

  private static void setValue(FieldVector vector, Column column, int index,
                               JsonNode value,
                               Map<String, Map<String, Integer>> dictionaries) {
    if (value == null || value.isNull()) {
      vector.setNull(index);
      return;
    }
    if (column.isText() && vector instanceof IntVector codes) {
      // Dictionary-encoded column: the vector holds Int32 codes,
      // the dictionary itself travels in the IPC stream.
      Integer code = dictionaries.get(column.name()).get(value.asText());
      if (code == null) {
        throw new IllegalStateException(
            "Value missing from dictionary for " + column.name());
      }
      codes.setSafe(index, code);
    } else if (vector instanceof DecimalVector decimal) {
      // NDJSON carries decimals as strings; Decimal128 stores exact.
      decimal.setSafe(index, new BigDecimal(value.asText()));
    } else if (vector instanceof DateDayVector date) {
      date.setSafe(index, (int) Date.valueOf(value.asText())
          .toLocalDate().toEpochDay());
    } else if (vector instanceof BigIntVector bigInt) {
      bigInt.setSafe(index, value.asLong());
    } else if (vector instanceof IntVector intVector) {
      intVector.setSafe(index, value.asInt());
    } else if (vector instanceof VarCharVector varChar) {
      varChar.setSafe(index, value.asText().getBytes(StandardCharsets.UTF_8));
    } else {
      throw new IllegalStateException("Unsupported vector " + vector.getClass());
    }
  }

}
