import { expect, test, type Page } from "@playwright/test";

/** Open the demos page and switch to the advanced pivot tab. */
async function openPivot(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto("/demos");
  await page.getByRole("button", { name: /Pivot grid \(advanced\)/ }).click();
  await expect(page.getByText(/50,000 sales rows/)).toBeVisible();
  return errors;
}

test("loads with no console errors and renders the canvas grid", async ({ page }) => {
  const errors = await openPivot(page);
  await expect(
    page.getByRole("grid", { name: /Pivot result, \d+ rows by \d+ columns/ }),
  ).toBeVisible();
  await expect(page.locator(".cc-canvas-grid canvas")).toBeVisible();
  expect(errors).toEqual([]);
});

test("drag a field into Rows via HTML5 drag-and-drop", async ({ page }) => {
  await openPivot(page);
  const rowsZone = page.locator(".cc-zone", {
    has: page.locator(".cc-zone-title", { hasText: /^Rows$/ }),
  });
  await expect(rowsZone.getByLabel("Remove Channel")).toHaveCount(0);
  // Real HTML5 DnD contract: one DataTransfer shared across
  // dragstart -> dragover -> drop, dispatched in the browser.
  await page.evaluate(() => {
    const field = [...document.querySelectorAll(".cc-field")].find((el) =>
      el.textContent?.includes("Channel"),
    );
    const zone = [...document.querySelectorAll(".cc-zone")].find((el) =>
      el.querySelector(".cc-zone-title")?.textContent === "Rows",
    );
    if (!field || !zone) throw new Error("field or Rows zone not found");
    const dataTransfer = new DataTransfer();
    field.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer }));
    zone.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }),
    );
    zone.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }),
    );
  });
  await expect(rowsZone.getByLabel("Remove Channel")).toBeVisible();
});

test("slicer toggle filters and clears", async ({ page }) => {
  await openPivot(page);
  const slicer = page.getByRole("group", { name: "Channel slicer" });
  const online = slicer.getByRole("button", { name: "Online" });
  await online.click();
  await expect(online).toHaveAttribute("aria-pressed", "true");
  await slicer.getByRole("button", { name: "Clear" }).click();
  await expect(online).toHaveAttribute("aria-pressed", "false");
});

test("DOM renderer: header sorting and header filter dropdown", async ({ page }) => {
  await openPivot(page);
  await page.getByLabel(/Renderer:/).selectOption("dom");
  await expect(page.getByRole("grid")).toBeVisible();

  // Header sorting: click the Sales measure header, arrow appears.
  const salesHeader = page.locator(".cc-col-header", { hasText: /^Sales/ }).first();
  await salesHeader.click();
  await expect(salesHeader).toContainText("▼");

  // Header filter: open the Region member checklist, uncheck North,
  // North row headers disappear.
  await page.getByLabel("Filter Region").click();
  const north = page.getByLabel("North", { exact: true });
  await expect(north).toBeChecked();
  // click, not uncheck(): applying the filter removes North from
  // the member list itself, so the checkbox unmounts.
  await north.click();
  await expect(
    page.locator(".cc-row-header", { hasText: /^North$/ }),
  ).toHaveCount(0);
});

test("DOM renderer: in-cell editor validation rejects bad input", async ({ page }) => {
  await openPivot(page);
  await page.getByLabel(/Renderer:/).selectOption("dom");
  const cell = page.getByRole("gridcell").first();
  await cell.click();
  await page.keyboard.press("F2");
  const editor = page.locator("input.cc-editor");
  await expect(editor).toBeVisible();
  await editor.fill("-5");
  await page.keyboard.press("Enter");
  // min: 0 validation — editor stays open with an alert.
  await expect(page.getByText("Minimum is 0")).toBeVisible();
  await expect(editor).toBeVisible();
  await page.keyboard.press("Escape");
});

test("projection subset then late-fetch merge", async ({ page }) => {
  await openPivot(page);
  await expect(page.getByText(/\(7\/7 columns\)/)).toBeVisible();
  await page.getByRole("button", { name: /Load subset/ }).click();
  await expect(page.getByText(/\(5\/7 columns\)/)).toBeVisible();
  await page.getByRole("button", { name: /Late-fetch Profit\+Units/ }).click();
  await expect(page.getByText(/\(7\/7 columns\)/)).toBeVisible();
});

test("export CSV triggers a download with pivot content", async ({ page }) => {
  await openPivot(page);
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("cubecat-pivot.csv");
  const path = await download.path();
  expect(path).toBeTruthy();
});
