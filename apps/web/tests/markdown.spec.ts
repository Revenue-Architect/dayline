import { expect, test } from "@playwright/test";
import { card, stubApi } from "./stub-api";
test("a Markdown table in a card renders as a table", async ({ page }) => {
  await stubApi(page, [card({ id: "m1", kind: "report", title: "Timeline", body: { format: "markdown", content: "Plan:\n\n| Step | What |\n| --- | --- |\n| First | Migration starts |\n| Then | Staging ready |\n\n~~old date~~" } as never })]);
  await page.goto("/inbox?view=all&card=m1");
  await expect(page.getByRole("table")).toBeVisible();
  await expect(page.getByRole("cell", { name: "Migration starts" })).toBeVisible();
});
