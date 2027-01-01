package io.cubecat.example;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.sql.Date;
import java.time.LocalDate;
import java.util.Random;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/**
 * Simulates the Oracle extract source table in H2.
 *
 * Column types mirror Oracle: NUMBER(20) ids (values beyond 2^53),
 * NUMBER(20,6) pricing/cost as DECIMAL(20,6), text dimensions and a
 * TXN_MONTH key spanning 202501..202612.
 */
@Component
public class DemoDataInitializer implements ApplicationRunner {
  private static final Logger log = LoggerFactory.getLogger(DemoDataInitializer.class);

  private final JdbcTemplate jdbc;
  private final int rows;

  public DemoDataInitializer(
      DataSource dataSource,
      @Value("${cubecat.demo.rows:50000}") int rows) {
    this.jdbc = new JdbcTemplate(dataSource);
    this.rows = rows;
  }

  @Override
  public void run(ApplicationArguments args) {
    jdbc.execute("DROP TABLE IF EXISTS ORDER_LINES");
    jdbc.execute("""
        CREATE TABLE ORDER_LINES (
          ORDER_ID        DECIMAL(20,0),
          CUSTOMER_ID     DECIMAL(20,0),
          REGION          VARCHAR(32),
          COUNTRY         VARCHAR(8),
          CITY            VARCHAR(32),
          CHANNEL         VARCHAR(32),
          PRODUCT_LINE    VARCHAR(32),
          SKU             VARCHAR(32),
          CUSTOMER_SEGMENT VARCHAR(32),
          SALES_REP       VARCHAR(32),
          WAREHOUSE       VARCHAR(32),
          CURRENCY        VARCHAR(8),
          STATUS          VARCHAR(32),
          TXN_MONTH       VARCHAR(6),
          TXN_DATE        DATE,
          QTY             INT,
          UNIT_PRICE      DECIMAL(20,6),
          PRICE           DECIMAL(20,6),
          COST            DECIMAL(20,6),
          NET_AMOUNT      DECIMAL(20,6),
          MARGIN_AMOUNT   DECIMAL(20,6),
          DISCOUNT_AMOUNT DECIMAL(20,6),
          TAX_AMOUNT      DECIMAL(20,6),
          FX_RATE         DECIMAL(20,6)
        )""");

    // Without indexes H2 plans the extract join as a nested loop;
    // real Oracle extracts rely on indexes/statistics likewise.
    jdbc.execute("CREATE INDEX IF NOT EXISTS IDX_ORDER_LINES_REGION ON ORDER_LINES(REGION)");
    jdbc.execute("CREATE INDEX IF NOT EXISTS IDX_ORDER_LINES_MONTH ON ORDER_LINES(TXN_MONTH)");

    String[] regions = {"North", "South", "East", "West", "Central", "APAC", "EMEA", "LATAM"};
    String[] countries = {"TW", "JP", "KR", "SG", "AU", "DE", "FR", "US"};
    String[] cities = {"Taipei", "Tokyo", "Seoul", "Singapore", "Sydney", "Berlin", "Paris", "Austin"};
    String[] channels = {"Online", "Retail", "Partner", "Direct", "Wholesale"};
    String[] productLines = {"Servers", "Laptops", "Phones", "Tablets", "Monitors",
        "Printers", "Storage", "Network", "Wearables", "Accessories"};
    String[] segments = {"Enterprise", "SMB", "Consumer", "Government"};
    String[] statuses = {"SHIPPED", "DELIVERED", "PENDING", "INVOICED"};
    Random rand = new Random(20270101L);

    String insert = "INSERT INTO ORDER_LINES VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    int batchSize = 1000;
    for (int start = 0; start < rows; start += batchSize) {
      int end = Math.min(rows, start + batchSize);
      int from = start;
      jdbc.batchUpdate(insert, new org.springframework.jdbc.core.BatchPreparedStatementSetter() {
        @Override
        public void setValues(java.sql.PreparedStatement ps, int i) throws java.sql.SQLException {
          int row = from + i;
          int monthIndex = rand.nextInt(24);
          int year = 2025 + monthIndex / 12;
          int month = monthIndex % 12 + 1;
          String txnMonth = String.format("%04d%02d", year, month);
          int region = rand.nextInt(regions.length);
          int product = rand.nextInt(productLines.length);
          int qty = 1 + rand.nextInt(50);
          BigDecimal unitPrice = money(100 + product * 137.0, rand);
          BigDecimal price = unitPrice.multiply(BigDecimal.valueOf(qty));
          BigDecimal cost = price.multiply(BigDecimal.valueOf(0.55 + rand.nextDouble() * 0.25))
              .setScale(6, RoundingMode.HALF_UP);

          int c = 1;
          // NUMBER(20) beyond 2^53: exact only as BigDecimal / string.
          ps.setBigDecimal(c++, new BigDecimal("9007199254740993").add(BigDecimal.valueOf(row)));
          ps.setBigDecimal(c++, new BigDecimal("8000000000000000000").add(BigDecimal.valueOf(rand.nextInt(100000))));
          ps.setString(c++, regions[region]);
          ps.setString(c++, countries[region]);
          ps.setString(c++, cities[region]);
          ps.setString(c++, channels[rand.nextInt(channels.length)]);
          ps.setString(c++, productLines[product]);
          ps.setString(c++, "SKU-" + (100000 + rand.nextInt(2000)));
          ps.setString(c++, segments[rand.nextInt(segments.length)]);
          ps.setString(c++, "Rep-" + (1 + rand.nextInt(200)));
          ps.setString(c++, "WH-" + regions[region].substring(0, 3).toUpperCase() + "-01");
          ps.setString(c++, "USD");
          ps.setString(c++, statuses[rand.nextInt(statuses.length)]);
          ps.setString(c++, txnMonth);
          ps.setDate(c++, Date.valueOf(LocalDate.of(year, month, 1 + rand.nextInt(28))));
          ps.setInt(c++, qty);
          ps.setBigDecimal(c++, unitPrice);
          ps.setBigDecimal(c++, price.setScale(6, RoundingMode.HALF_UP));
          ps.setBigDecimal(c++, cost);
          ps.setBigDecimal(c++, price.multiply(BigDecimal.valueOf(0.95)).setScale(6, RoundingMode.HALF_UP));
          ps.setBigDecimal(c++, price.subtract(cost).setScale(6, RoundingMode.HALF_UP));
          ps.setBigDecimal(c++, price.multiply(BigDecimal.valueOf(0.05)).setScale(6, RoundingMode.HALF_UP));
          ps.setBigDecimal(c++, price.multiply(BigDecimal.valueOf(0.05)).setScale(6, RoundingMode.HALF_UP));
          ps.setBigDecimal(c, BigDecimal.valueOf(0.9 + rand.nextDouble() * 0.2).setScale(6, RoundingMode.HALF_UP));
        }

        @Override
        public int getBatchSize() {
          return end - from;
        }
      });
    }
    log.info("Demo ORDER_LINES ready: {} rows", rows);
  }

  private static BigDecimal money(double base, Random rand) {
    return BigDecimal.valueOf(base * (0.5 + rand.nextDouble()))
        .setScale(6, RoundingMode.HALF_UP);
  }
}
