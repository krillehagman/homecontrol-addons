import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(join(process.env.BROWSER_TEST_MODULES, "ingress-browser.mjs"));
const { chromium } = require("playwright-core");
const browser = await chromium.launch({ executablePath: process.env.BROWSER_TEST_CHROME, headless: true });
const base = "http://127.0.0.1:8910";
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base);
  const panel = page.frameLocator('iframe[title="Home Control reliability"]');
  await panel.getByRole("heading", { name: "Home reliability" }).waitFor();
  await panel.getByRole("button", { name: /Recorder test/ }).first().click();
  await panel.getByRole("heading", { name: "Availability timeline" }).waitFor();
  assert.equal(await panel.locator("body").evaluate(body => body.scrollWidth <= body.ownerDocument.defaultView.innerWidth), true);
  assert.deepEqual(errors, []);
  const write = await page.request.post(base + "/api/hassio_ingress/test-panel/v1/availability-report");
  assert.equal(write.status(), 405);
} finally {
  await browser.close();
}
