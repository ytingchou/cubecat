package io.cubecat.example;

/**
 * Extract parameters. In the real system there are very many of
 * these; every one is bound via PreparedStatement, never concatenated
 * into SQL. Null means "no filter" for the optional fields.
 */
public record QueryParams(
    String monthFrom,
    String monthTo,
    String region,
    String channel,
    String productLine,
    Integer minQty) {

  public QueryParams normalized() {
    return new QueryParams(
        monthFrom == null ? "202501" : monthFrom,
        monthTo == null ? "202612" : monthTo,
        emptyToNull(region),
        emptyToNull(channel),
        emptyToNull(productLine),
        minQty == null ? 0 : minQty);
  }

  private static String emptyToNull(String value) {
    return value == null || value.isBlank() ? null : value;
  }

  /** Canonical form for the result-cache hash. */
  public String canonical() {
    QueryParams p = normalized();
    return String.join("|",
        p.monthFrom, p.monthTo,
        String.valueOf(p.region), String.valueOf(p.channel),
        String.valueOf(p.productLine), String.valueOf(p.minQty));
  }
}
