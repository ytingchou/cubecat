package io.cubecat.example;

import java.util.concurrent.Executor;
import java.util.concurrent.ThreadPoolExecutor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration
public class AppConfig {

  /**
   * Bounded executor: backpressure instead of an Oracle thundering
   * herd. Excess submissions queue, then reject with 503-worthy
   * RejectedExecutionException rather than piling onto the DB.
   */
  @Bean(name = "queryExecutor")
  public Executor queryExecutor(
      @Value("${cubecat.query.executor.core-size:2}") int coreSize,
      @Value("${cubecat.query.executor.max-size:4}") int maxSize,
      @Value("${cubecat.query.executor.queue-capacity:20}") int queueCapacity) {
    ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
    executor.setCorePoolSize(coreSize);
    executor.setMaxPoolSize(maxSize);
    executor.setQueueCapacity(queueCapacity);
    executor.setThreadNamePrefix("extract-job-");
    executor.setRejectedExecutionHandler(new ThreadPoolExecutor.AbortPolicy());
    executor.initialize();
    return executor;
  }

  /** Next.js dev server calls Spring Boot directly from the browser. */
  @Bean
  public WebMvcConfigurer corsConfigurer() {
    return new WebMvcConfigurer() {
      @Override
      public void addCorsMappings(CorsRegistry registry) {
        registry.addMapping("/api/**")
            .allowedOrigins("http://localhost:3000")
            .allowedMethods("GET", "POST")
            .exposedHeaders("X-Row-Count", "X-Cached");
      }
    };
  }
}
