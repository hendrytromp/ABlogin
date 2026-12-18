import { chromium } from "playwright";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

const reference = process.argv[2];
const testHeadless = process.argv.includes("--headless-test");
const tracePrint = process.argv.includes("--trace-print");
if (!/^\d{8}-\d+-\d+$/.test(reference ?? "")) {
  console.error("Usage: node transactionProofLocal.js <bank-reference>");
  process.exit(1);
}

const bank = "https://onlinebank.arubabank.com";
let browser = await chromium.launch({ headless: false });
const input = createInterface({ input: stdin, output: stdout });
let stage = "open-bank";
try {
  let page = await browser.newPage();
  await page.goto(bank);
  await input.question("Sign in, open the account history, and locate the payment. Then press Enter here. ");

  const url = new URL(page.url());
  if (url.origin !== bank || url.pathname !== "/transactions/overview") {
    throw new Error("Open the account's transaction history before pressing Enter.");
  }

  if (testHeadless) {
    const storageState = await page.context().storageState({ indexedDB: true });
    await browser.close();
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      storageState,
      viewport: { width: 1600, height: 1000 },
    });
    page = await context.newPage();
    await page.goto(url.href, { waitUntil: "domcontentloaded" });
    await page.getByRole("row").first().waitFor({ timeout: 15000 }).catch((error) => {
      if (new URL(page.url()).pathname !== "/transactions/overview") {
        throw new Error("The headless browser was redirected away from transaction history.");
      }
      throw error;
    });
  }

  stage = "open-payment-menu";
  const row = page.getByRole("row").filter({
    has: page.getByText(`Reference number: ${reference}`, { exact: true }),
  });
  const printOption = page.getByText("Print to PDF", { exact: true }).filter({ visible: true });
  if (await printOption.isVisible()) {
    await page.keyboard.press("Escape");
    await printOption.waitFor({ state: "hidden", timeout: 5000 });
  }
  if (testHeadless) {
    await row.evaluate((element) => {
      element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    }, undefined, { timeout: 10000 });
  }
  if (tracePrint) {
    page.context().on("response", (response) => {
      const request = response.request();
      const url = new URL(request.url());
      if (url.origin !== bank || !["document", "xhr", "fetch"].includes(request.resourceType())) return;
      const pathname = url.pathname.split("/").map((segment) =>
        /^[a-z][a-z0-9.-]{0,39}$/i.test(segment) || /^v\d+$/i.test(segment)
          ? segment
          : segment ? ":redacted" : ""
      ).join("/");
      console.error("Print request:", JSON.stringify({
        method: request.method(),
        path: pathname,
        status: response.status(),
        type: request.resourceType(),
        queryKeys: [...new Set(url.searchParams.keys())],
      }));
    });
  }
  let proof;
  if (tracePrint) {
    stage = "wait-for-manual-print";
    const popup = page.context().waitForEvent("page", { timeout: 120000 });
    console.error(`Trace ready. In the browser, open the menu for ${reference} and click Print to PDF manually.`);
    proof = await popup;
  } else {
  await row.getByRole("button").click({ timeout: 10000 });
  stage = "click-print-option";
  await printOption.waitFor({ state: "visible", timeout: 5000 });
  const hit = await printOption.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const stack = document.elementsFromPoint(x + width / 2, y + height / 2);
    return stack.slice(0, 5).map((node) => ({
      tag: node.tagName,
      classes: Array.from(node.classList).slice(0, 5),
      isPrintOption: node === element || element.contains(node),
    }));
  }, undefined, { timeout: 1500 }).catch(() => null);
  try {
    [proof] = await Promise.all([
      page.waitForEvent("popup", { timeout: 15000 }),
      printOption.click({ timeout: 5000 }),
    ]);
  } catch (error) {
    if (/intercepts pointer events/i.test(error.message)) {
      console.error("Print menu hit test:", JSON.stringify(hit ?? { unavailable: true }));
      const intercepted = [...error.message.matchAll(/<([\w-]+)(?:\s+class="([\w -]+)")?[^>]*>[^\n]*intercepts pointer events/gi)]
        .map(([, tag, classes]) => ({ tag, classes }));
      if (intercepted.length) console.error("Click interceptors:", JSON.stringify(intercepted.slice(-3)));
    }
    throw error;
  }
  }
  stage = "verify-proof";
  await proof.waitForURL(`${bank}/transactions/printstatements`);
  await proof.getByText("PROOF OF PAYMENT", { exact: true }).waitFor();
  await proof.getByText(reference, { exact: true }).waitFor();
  const rawText = await proof.locator("body").innerText();
  console.log(JSON.stringify({ reference, rawText }, null, 2));
} catch (error) {
  const reason = [
    [/intercepts pointer events/i, "Another element covered the print option."],
    [/element is not enabled/i, "The print option was disabled."],
    [/element is not stable/i, "The print option kept moving."],
    [/outside of the viewport/i, "The print option was outside the viewport."],
  ].find(([pattern]) => pattern.test(error.message))?.[1];
  console.error(`[${stage}] ${error.message.split("\n")[0]}`);
  if (reason) console.error(reason);
  process.exitCode = 1;
} finally {
  input.close();
  await browser.close();
}
