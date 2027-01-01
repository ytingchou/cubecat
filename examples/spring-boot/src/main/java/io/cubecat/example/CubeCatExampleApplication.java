package io.cubecat.example;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

/**
 * CubeCat backend example: Next.js + Spring Boot + Oracle.
 *
 * The backend executes one complex SQL extract (CTE + joins, up to
 * ~4 minutes, no pagination) as an async job and streams the result
 * as NDJSON. See docs/backend-spring-boot.md in the repo root.
 */
@SpringBootApplication
public class CubeCatExampleApplication {
  public static void main(String[] args) {
    SpringApplication.run(CubeCatExampleApplication.class, args);
  }
}
