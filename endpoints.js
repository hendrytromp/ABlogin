import { clearBankSessionAlert, sendBankSyncAlert } from "./bankSyncAlerts.js";
import { bankSessionTable } from "./bankSessionTable.js";
import express from "express";
import axios from "axios";
import cron from "node-cron";
import { BankFeedSessionExpired, FeedError, createBankFeedWorker, isBankFeedSessionExpired } from "./bankFeedCron.js";
import { createClient } from "@supabase/supabase-js";
import { CookieJar } from "tough-cookie";
import { wrapper } from "axios-cookiejar-support";
import dotenv from "dotenv";
import { decrypt, encrypt } from "./cryptoHelpers.js";
import multer from "multer";
import pdfParse from "pdf-parse/lib/pdf-parse.js"; // ✅ Direct import to avoid test PDF issue
import { chromium } from "playwright";
const upload = multer();



dotenv.config();
const router = express.Router();

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const jar = new CookieJar();
const client = wrapper(
  axios.create({
    jar,
    withCredentials: true,
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/81.0.4044.122 Safari/537.36",
      Accept: "application/json; charset=utf-8",
      "Content-Type": "application/json",
      DNT: 1,
      Origin: "https://onlinebank.arubabank.com",
      Referer: "https://onlinebank.arubabank.com/dashboard",
    },
  })
);

router.post("/logout", async (req, res) => {
  const { org_uuid, ab_login_uuid: requestedUuid, purpose, entity_uuid } = req.query;
  const table = bankSessionTable(purpose);
  if (!table) return res.status(400).json({ error: "Invalid bank login purpose." });
  const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (typeof org_uuid !== "string" || !uuidPattern.test(org_uuid)
    || (requestedUuid !== undefined && (typeof requestedUuid !== "string" || !uuidPattern.test(requestedUuid)))) {
    return res.status(400).json({ error: "Valid org_uuid and ab_login_uuid are required." });
  }

  try {
    const ab_login_uuid = await resolveBankConnection(org_uuid, requestedUuid, purpose, entity_uuid);
    if (!ab_login_uuid) return res.sendStatus(204);
    const connection = { org_uuid, ab_login_uuid };
    const { data: session, error: lookupError } = await supabase
      .from(table)
      .select("cookie, token")
      .match(connection)
      .maybeSingle();

    if (lookupError) throw lookupError;
    if (!session) return res.sendStatus(204);

    if (session.cookie) {
      const headers = { Cookie: decrypt(session.cookie) };
      if (session.token) {
        headers.__requestverificationtoken = decrypt(session.token);
      }

      try {
        await axios.delete("https://onlinebank.arubabank.com/api/v2/account/login", {
          headers,
          maxRedirects: 0,
          timeout: 10000,
        });
      } catch (error) {
        // A failed logout can also mean the saved cookie has already expired.
        // Check the cookie on a read-only endpoint before clearing it locally.
        let expired = false;
        try {
          await getAccountOverview(headers.Cookie, AbortSignal.timeout(5000));
        } catch (probeError) {
          expired = isBankFeedSessionExpired(probeError);
        }
        if (!expired) {
          console.error("Aruba Bank logout failed:", error.response?.status ?? error.code);
          return res.status(502).json({ error: "Aruba Bank did not confirm logout." });
        }
      }
    }

    const update = supabase
      .from(table)
      .update({ cookie: null, token: null, cron_active: false })
      .match(connection);
    const sameCookie = session.cookie === null
      ? update.is("cookie", null)
      : update.eq("cookie", session.cookie);
    const { data: cleared, error } = await (session.token === null
      ? sameCookie.is("token", null)
      : sameCookie.eq("token", session.token))
      .select("ab_login_uuid")
      .maybeSingle();

    if (error) throw error;
    if (!cleared) {
      return res.status(409).json({ error: "The saved session changed during logout." });
    }
    return res.sendStatus(204);
  } catch (error) {
    console.error("Failed to clear ABlogin session:", error.message);
    return res.status(500).json({ error: "Failed to clear session." });
  }
});

async function resolveBankConnection(orgUuid, connectionUuid, purpose, entityUuid) {
  let query = supabase.from(bankSessionTable(purpose)).select("ab_login_uuid").eq("org_uuid", orgUuid);
  if (entityUuid) query = query.eq("entity_uuid", entityUuid);
  if (connectionUuid) query = query.eq("ab_login_uuid", connectionUuid);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data?.ab_login_uuid ?? null;
}

async function getLoginDetails(org_uuid, ab_login_uuid, { includeUsername = false, requireAccount = true, purpose } = {}) {
  const { data, error } = await supabase
    .from(bankSessionTable(purpose))
    .select(includeUsername ? "cookie, accountId, token, username_encrypted" : "cookie, accountId, token")
    .eq("org_uuid", org_uuid)
    .eq("ab_login_uuid", ab_login_uuid)
    .single();

  if (error) {
    console.error("❌ Supabase fetch error:", error.message);
    throw new Error("Failed to retrieve login details");
  }

  if (!data?.cookie || !data?.token) throw new BankFeedSessionExpired();
  if (requireAccount && !data.accountId) {
    throw new Error("Login details not found or missing fields");
  }

  return {
    cookie: decrypt(data.cookie),
    token: decrypt(data.token),
    accountId: data.accountId,
    usernameEncrypted: data.username_encrypted,
    storedCookie: data.cookie,
  };
}

function extractPrimaryAccountId(overview) {
  const portfolios = overview?.portfolios || [];
  const products = portfolios[0]?.products || [];
  return products[0]?.accountId || null;
}

async function refreshBankSession(cookie) {
  const bankOrigin = "https://onlinebank.arubabank.com";
  const overviewUrl = bankOrigin + "/api/v2/JSSTBAccounts/getaccountoverview";
  const sessionJar = new CookieJar();
  for (const cookiePair of cookie.split(";")) {
    if (cookiePair.trim()) {
      await sessionJar.setCookie(cookiePair.trim() + "; Path=/; Secure", bankOrigin, { ignoreError: true });
    }
  }

  // Keep Aruba Bank's replacement cookies isolated to this connection.
  const sessionClient = wrapper(axios.create({ jar: sessionJar, headers: client.defaults.headers, timeout: 10000 }));
  const refreshed = await sessionClient.get(bankOrigin + "/api/v2/general/refreshsession");
  if (isBankFeedSessionExpired({ response: refreshed })) throw new BankFeedSessionExpired();

  const overview = await sessionClient.get(overviewUrl, { headers: { "Cache-Control": "no-cache" } });
  if (isBankFeedSessionExpired({ response: overview })) throw new BankFeedSessionExpired();
  const refreshedCookie = await sessionJar.getCookieString(overviewUrl);
  if (!refreshedCookie || !Array.isArray(overview.data?.portfolios)) {
    throw new Error("Bank returned an invalid account overview after refresh.");
  }

  return { overview: overview.data, cookie: refreshedCookie };
}

// Cron: refresh session every 4 minutes for all active sessions
async function refreshSavedSessions(purpose) {
  const table = bankSessionTable(purpose);
  try {
    const { data: activeSessions, error } = await supabase
      .from(table)
      .select("org_uuid, ab_login_uuid, cookie, accountId")
      .eq("cron_active", true);

    if (error) throw new Error("Failed to fetch active sessions");

    for (const { org_uuid, ab_login_uuid, cookie, accountId } of activeSessions) {
      try {
        const decryptedCookie = decrypt(cookie);
        const refreshed = await refreshBankSession(decryptedCookie);
        const refreshedAccountId = extractPrimaryAccountId(refreshed.overview);

        const update = { last_connection_synced_at: new Date().toISOString(), session_alert_sent_at: null };
        if (refreshed.cookie !== decryptedCookie) update.cookie = encrypt(refreshed.cookie);
        if (refreshedAccountId && refreshedAccountId !== accountId) update.accountId = refreshedAccountId;
        const { error: updateErr } = await supabase.from(table)
          .update(update)
          .match({ org_uuid, ab_login_uuid, cookie, cron_active: true });
        if (updateErr) throw updateErr;
      } catch (innerErr) {
        await sendBankSyncAlert(supabase, {
          orgUuid: org_uuid, purpose, connectionId: ab_login_uuid,
          expired: isBankFeedSessionExpired(innerErr), bankStatus: innerErr?.response?.status, label: "Aruba Bank session refresh",
        });
      }
    }
  } catch (err) {
    console.error("❌ Global refresh job failed:", err.message);
  }
}

cron.schedule("*/4 * * * *", async () => {
  await Promise.all([refreshSavedSessions("manual"), refreshSavedSessions("automatic")]);
});

export async function switchPortfolioRaw(portfolioId, encryptedCookie) {
  try {
    const cookie = decrypt(encryptedCookie);
    const token = await getVerificationToken(cookie); // 🔥 fetch fresh token using cookie

    const response = await axios.put(
      "https://onlinebank.arubabank.com/api/v2/general/portfolio",
      { portfolioId },
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/81.0.4044.122 Safari/537.36",
          Accept: "application/json; charset=utf-8",
          "Content-Type": "application/json",
          Cookie: cookie,
          __requestverificationtoken: token,
          Referer: "https://onlinebank.arubabank.com/dashboard",
          Origin: "https://onlinebank.arubabank.com",
          DNT: "1",
        },
      }
    );

    const data = response.data;
    if (data.updated) {
      console.log("✅ Portfolio switched successfully via API.");
      return { success: true, updated: true };
    } else {
      console.warn("⚠️  Portfolio switch response OK but no 'updated' flag.");
      return { success: true, updated: false };
    }
  } catch (err) {
    if (err.response) {
      console.error("❌ Switch failed:", err.response.status, err.response.data);
      return {
        error: `Status ${err.response.status}`,
        response: err.response.data,
      };
    } else {
      console.error("❌ Axios error:", err.message);
      return { error: err.message };
    }
  }
}

export async function getPortfolios(cookie, signal) {
  const { data } = await axios.get("https://onlinebank.arubabank.com/api/v2/general/portfolio", {
    headers: { Cookie: cookie }, signal,
  });
  return data;
}

export async function getAccountOverview(cookie, signal) {
  const response = await axios.get(
    "https://onlinebank.arubabank.com/api/v2/JSSTBAccounts/getaccountoverview",
    { headers: { Cookie: cookie }, signal }
  );
  if (isBankFeedSessionExpired({ response })) throw new BankFeedSessionExpired();
  return response.data;
}

export async function getVerificationToken(cookie, signal, bankClient = client) {
  try {
    const headers = {
      ...(cookie ? { Cookie: cookie } : {}),
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
      Referer: "https://onlinebank.arubabank.com/",
    };

    const response = await bankClient.get(
      "https://onlinebank.arubabank.com/transactions/searchanddownload",
      { headers, signal }
    );

    if (isBankFeedSessionExpired({ response })) throw new BankFeedSessionExpired();
    const { appStateHtml, inputValue: tokenFromInput } = readVerificationFields(response.data);
    if (tokenFromInput) {
      return tokenFromInput;
    }

    if (!appStateHtml) {
      throw new Error("❌ __RequestVerificationToken not found in #my-app-state.");
    }

    const tokenFromState = extractVerificationToken(appStateHtml);
    if (!tokenFromState) {
      throw new Error("Bank page did not provide the expected verification token.");
    }
    return tokenFromState;
  } catch (err) {
    console.error("❌ Error getting verification token:", err.message);
    throw err;
  }
}




function maskBankUsername(encrypted) {
  if (!encrypted) return null;
  const chars = Array.from(decrypt(encrypted));
  return chars.length > 2 ? chars[0] + "•".repeat(chars.length - 2) + chars.at(-1) : "•".repeat(chars.length);
}

router.get("/connection", async (req, res) => {
  const { org_uuid, purpose, entity_uuid } = req.query;
  const table = bankSessionTable(purpose);
  if (!table) return res.status(400).json({ error: "Invalid bank login purpose." });
  try {
    let query = supabase.from(table).select("ab_login_uuid, username_encrypted, last_connection_synced_at, has_saved_session:cookie")
      .eq("org_uuid", org_uuid);
    if (entity_uuid) query = query.eq("entity_uuid", entity_uuid);
    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    return res.json({ purpose: purpose ?? "manual", entityUuid: entity_uuid ?? null, connection: data?.username_encrypted ? {
      id: data.ab_login_uuid,
      maskedUsername: maskBankUsername(data.username_encrypted),
      hasSession: Boolean(data.has_saved_session),
      lastConnectionSyncedAt: data.last_connection_synced_at,
    } : null });
  } catch {
    return res.status(502).json({ error: "Could not load the saved bank connection." });
  }
});

router.get("/accountoverview", async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid: requestedUuid } = req.query;
    const ab_login_uuid = await resolveBankConnection(org_uuid, requestedUuid, undefined, req.query.entity_uuid);
    if (!ab_login_uuid) return res.status(404).json({ error: "Connect an Aruba Bank account first." });
    const { cookie, usernameEncrypted } = await getLoginDetails(org_uuid, ab_login_uuid, { includeUsername: true, requireAccount: false });
    const overview = await getAccountOverview(cookie);
    res.json({ ...overview, maskedUsername: maskBankUsername(usernameEncrypted) });
  } catch (err) {
    res.status(502).json({ error: "Could not load the account overview. Sign in to Aruba Bank again if the session expired." });
  }
});

export async function getTransactions(accountId, cookie, pageNumber = 1) {
  const { data } = await client.get(
    `https://onlinebank.arubabank.com/api/v2/transactionoverview/get?accountNumber=${accountId}&pageNumber=${pageNumber}`,
    {
      headers: {
        Cookie: cookie, // ✅ correct
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/81.0.4044.122 Safari/537.36",
        Accept: "application/json",
      },
    }
  );
  return data;
}

function extractTransactionOverviewId(transaction) {
  return (
    transaction?.overviewId ||
    transaction?.overviewID ||
    transaction?.transactionOverviewId ||
    transaction?.transactionOverviewID ||
    transaction?.id ||
    null
  );
}

function parseBrowserCookies(cookieHeader) {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const separatorIndex = part.indexOf("=");
      const name = separatorIndex >= 0 ? part.slice(0, separatorIndex).trim() : part;
      const value = separatorIndex >= 0 ? part.slice(separatorIndex + 1).trim() : "";

      return {
        name,
        value,
        url: "https://onlinebank.arubabank.com",
      };
    });
}

function extractFieldValueFromProofText(text, label, nextLabels) {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lookahead = nextLabels
    .map((nextLabel) => nextLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const pattern = lookahead
    ? new RegExp(`(?:^|\\n)${escapedLabel}:\\s*([\\s\\S]*?)(?=\\n(?:${lookahead}):|$)`, "i")
    : new RegExp(`(?:^|\\n)${escapedLabel}:\\s*([\\s\\S]*?)$`, "i");
  const match = text.match(pattern);

  if (!match) {
    return null;
  }

  return match[1].replace(/\s*\n\s*/g, " ").replace(/\s{2,}/g, " ").trim() || null;
}

function extractProofDetailsFromText(text) {
  const normalizedText = text.replace(/\r/g, "");
  const labels = [
    "Date",
    "Beneficiary Name",
    "Beneficiary Account",
    "Ordering Name",
    "Ordering Account",
    "Description",
    "Type",
    "Status Description",
    "Reference Number",
  ];
  const details = {};

  labels.forEach((label, index) => {
    const nextLabels = labels.slice(index + 1);
    const value = extractFieldValueFromProofText(normalizedText, label, nextLabels);
    const key = label
      .replace(/[^a-zA-Z0-9 ]/g, "")
      .replace(/\s+(.)/g, (_, char) => char.toUpperCase())
      .replace(/^(.)/, (_, char) => char.toLowerCase());
    details[key] = value;
  });

  const amountMatch = normalizedText.match(
    /PROOF OF PAYMENT\s*([+-−])?\s*([A-Z]{3})\s+((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\s*\d{2})?)\s*(?=Date:)/i
  );
  if (amountMatch) {
    const [, sign, currencyCode, digits] = amountMatch;
    const magnitude = Number(digits.replace(/[,\s]/g, ""));
    if (Number.isFinite(magnitude)) {
      details.amount = sign === "-" || sign === "−" ? -magnitude : magnitude;
      details.currencyCode = currencyCode.toUpperCase();
    }
  }
  return details;
}

async function findTransactionMatch(cookie, accountId, matchers, maxPages = 10) {
  for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
    const data = await getTransactions(accountId, cookie, pageNumber);
    const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];

    if (items.length === 0) {
      return null;
    }

    const match = items.find((item) =>
      matchers.some(({ field, value }) => value && item?.[field] === value)
    );

    if (match) {
      return { pageNumber, transaction: match };
    }
  }

  return null;
}

async function getTransactionProofPage(cookie, overviewId) {
  const overviewUrl = `https://onlinebank.arubabank.com/transactions/overview?id=${encodeURIComponent(overviewId)}`;
  const headers = {
    Cookie: cookie,
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/81.0.4044.122 Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
    Referer: "https://onlinebank.arubabank.com/transactions",
  };

  // Prime the session with the selected transaction before requesting the print view.
  await client.get(overviewUrl, {
    headers,
    responseType: "text",
  });

  const response = await client.get(
    "https://onlinebank.arubabank.com/transactions/printstatements",
    {
      headers: {
        ...headers,
        Referer: overviewUrl,
      },
      responseType: "text",
    }
  );

  return response.data;
}

async function extractTransactionProofDetails(cookie, overviewId, reference) {
  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/81.0.4044.122 Safari/537.36",
    });
    await context.setExtraHTTPHeaders({
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
      DNT: "1",
    });
    await context.addCookies(parseBrowserCookies(cookie));

    const overviewPage = await context.newPage();
    const overviewUrl = `https://onlinebank.arubabank.com/transactions/overview?id=${encodeURIComponent(overviewId)}`;
    await overviewPage.goto(overviewUrl, { waitUntil: "domcontentloaded" });
    await overviewPage.waitForLoadState("networkidle").catch(() => {});

    const printOption = overviewPage.getByText("Print to PDF", { exact: false }).first();
    if (reference) {
      const label = overviewPage.getByText(`Reference number: ${reference}`, { exact: true });
      const row = overviewPage.getByRole("row").filter({ has: label });
      const menu = row.getByRole("button");
      try {
        await menu.waitFor({ state: "visible", timeout: 10000 });
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
        return { rawText: "", details: {}, diagnostics: {
          stage: "transaction-row-not-visible",
          pagePath: new URL(overviewPage.url()).pathname,
          visibleRows: await overviewPage.getByRole("row").count(),
        } };
      }
      await menu.click();
      await printOption.waitFor({ state: "visible", timeout: 5000 });
    }
    let printOptionVisible = false;

    try {
      await printOption.waitFor({ state: "visible", timeout: 3000 });
      printOptionVisible = true;
    } catch {
      const menuTriggerSelectors = [
        'button:has-text("=")',
        'a:has-text("=")',
        '[aria-haspopup="menu"]',
        '[aria-expanded="false"]',
      ];

      for (const selector of menuTriggerSelectors) {
        const trigger = overviewPage.locator(selector).first();
        if (await trigger.count()) {
          try {
            await trigger.click({ timeout: 2000 });
            await printOption.waitFor({ state: "visible", timeout: 2000 });
            printOptionVisible = true;
            break;
          } catch {
            // Try the next menu trigger candidate.
          }
        }
      }
    }

    if (!printOptionVisible) {
      const overviewText = await overviewPage.evaluate(() => document.body?.innerText || "");
      const overviewHtml = await overviewPage.content();
      return {
        overviewId,
        details: {},
        rawText: "",
        diagnostics: {
          title: await overviewPage.title(),
          url: overviewPage.url(),
          htmlPreview: overviewHtml.slice(0, 4000),
          textPreview: overviewText.slice(0, 1000),
          stage: "print-option-not-found",
        },
      };
    }

    const printPageResult = context.waitForEvent("page", { timeout: 10000 })
      .then((page) => ({ page }), (error) => ({ error }));
    await printOption.click();
    const result = await printPageResult;
    if (result.error) {
      return {
        overviewId,
        details: {},
        rawText: "",
        diagnostics: {
          title: await overviewPage.title(),
          url: overviewPage.url(),
          stage: "print-page-not-opened",
          error: result.error.message,
        },
      };
    }
    const printPage = result.page;
    await printPage.waitForLoadState("domcontentloaded");
    await printPage.waitForLoadState("networkidle").catch(() => {});
    await printPage.emulateMedia({ media: "print" });

    let proofTextReady = true;
    try {
      await printPage.waitForFunction(
        () => {
          const text = document.body?.innerText || "";
          return text.includes("PROOF OF PAYMENT") && text.includes("Reference Number:");
        },
        { timeout: 10000 }
      );
    } catch {
      proofTextReady = false;
    }

    const proofText = await printPage.evaluate(() => document.body?.innerText || "");
    const html = await printPage.content();
    const title = await printPage.title();
    const details = extractProofDetailsFromText(proofText);

    if (!proofTextReady && !proofText.trim()) {
      return {
        overviewId,
        details,
        rawText: proofText,
        diagnostics: {
          title,
          url: printPage.url(),
          htmlPreview: html.slice(0, 4000),
          textPreview: proofText.slice(0, 1000),
        },
      };
    }

    return {
      overviewId,
      details,
      rawText: proofText,
      diagnostics: {
        title,
        url: printPage.url(),
        htmlPreview: html.slice(0, 4000),
        textPreview: proofText.slice(0, 1000),
      },
    };
  } finally {
    await browser.close();
  }
}

router.get("/transactions", async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid, pageNumber = 1 } = req.query;

    if (!org_uuid || !ab_login_uuid) {
      return res.status(400).json({ error: "Missing org_uuid or ab_login_uuid" });
    }

    const { cookie, accountId } = await getLoginDetails(org_uuid, ab_login_uuid);

    if (!cookie || !accountId) {
      return res.status(404).json({ error: "Login details not found or missing accountId" });
    }

    const txns = await getTransactions(accountId, cookie, pageNumber);
    res.json(txns);
  } catch (err) {
    console.error("❌ Error in /transactions:", err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get("/transactionproof", async (req, res) => {
  try {
    const {
      org_uuid,
      ab_login_uuid,
      overviewId,
      transactionDetailRefId,
      bankMateReferenceNumber,
      referenceNumber,
      download,
    } = req.query;

    if (!org_uuid || !ab_login_uuid) {
      return res.status(400).json({ error: "Missing org_uuid or ab_login_uuid" });
    }

    const { cookie, accountId } = await getLoginDetails(org_uuid, ab_login_uuid);

    let resolvedOverviewId = overviewId;
    let matchedTransaction = null;

    if (!resolvedOverviewId) {
      const match = await findTransactionMatch(cookie, accountId, [
        { field: "transactionDetailRefId", value: transactionDetailRefId },
        { field: "bankMateReferenceNumber", value: bankMateReferenceNumber },
        { field: "referenceNumber", value: referenceNumber },
      ]);

      if (!match) {
        return res.status(404).json({
          error: "Transaction not found",
          searchedBy: {
            transactionDetailRefId: transactionDetailRefId || null,
            bankMateReferenceNumber: bankMateReferenceNumber || null,
            referenceNumber: referenceNumber || null,
          },
        });
      }

      matchedTransaction = match.transaction;
      resolvedOverviewId = extractTransactionOverviewId(matchedTransaction);

      if (!resolvedOverviewId) {
        return res.status(422).json({
          error: "Matched transaction, but no overviewId was present in the transaction response.",
          pageNumber: match.pageNumber,
          matchedTransaction,
        });
      }
    }

    const html = await getTransactionProofPage(cookie, resolvedOverviewId);

    if (download === "1" || download === "true") {
      res.setHeader("Content-Disposition", `attachment; filename="transaction-proof-${resolvedOverviewId}.html"`);
    }

    res.setHeader("Cache-Control", "no-store");
    if (matchedTransaction) {
      res.setHeader("X-Transaction-Match", "resolved-from-transaction-list");
    }
    res.type("html").send(html);
  } catch (err) {
    console.error("❌ Error in /transactionproof:", err.message);

    if (err.response?.data && typeof err.response.data === "string") {
      res.status(500).json({
        error: "Failed to fetch transaction proof page",
        preview: err.response.data.slice(0, 300),
      });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});

let localProofSession;
let localProofBusy = false;

async function findLocalTransactionMenu(page, reference) {
  const rowCandidates = [
    page.getByRole("row").filter({ hasText: reference }).first(),
    page.locator("tr").filter({ hasText: reference }).first(),
  ];

  for (const row of rowCandidates) {
    if (await row.count()) {
      const menu = row.getByRole("button").last();
      if (await menu.count()) return menu;
    }
  }

  // Aruba Bank sometimes renders history entries as cards instead of ARIA rows.
  // Start at the reference text and choose the nearest ancestor containing a button.
  const referenceText = page.getByText(reference, { exact: true }).first();
  if (await referenceText.count()) {
    const container = referenceText.locator("xpath=ancestor::*[.//button][1]");
    const menu = container.getByRole("button").last();
    if (await menu.count()) return menu;
  }

  return null;
}

async function handleLocalPaymentProof(res, orgUuid, loginUuid, reference) {
  if (typeof reference !== "string" || !/^\d{8}-\d+-\d+$/.test(reference)) {
    return res.status(400).json({ error: "A bankMateReferenceNumber is required in local browser mode." });
  }
  if (localProofBusy) {
    return res.status(409).json({ error: "A browser proof request is already in progress." });
  }

  localProofBusy = true;
  const bank = "https://onlinebank.arubabank.com";
  const owner = JSON.stringify([orgUuid, loginUuid]);
  const signInRequired = () => res.status(409).json({
    code: "BANK_BROWSER_SIGN_IN_REQUIRED",
    message: "Sign in in the local bank window, open the account history, then retry this request.",
  });
  let proof;
  let stage = "open-transaction-row";
  try {
    if (localProofSession?.browser.isConnected() && localProofSession.owner !== owner) {
      return res.status(409).json({ error: "Close the active proof browser before switching logins." });
    }
    if (!localProofSession?.browser.isConnected() || localProofSession.page.isClosed()) {
      await localProofSession?.browser.close();
      const browser = await chromium.launch({ headless: false });
      try {
        const page = await browser.newPage();
        await page.goto(bank, { waitUntil: "domcontentloaded" });
        localProofSession = { browser, page, owner };
      } catch (error) {
        await browser.close();
        throw error;
      }
      return signInRequired();
    }

    const { page } = localProofSession;
    const url = new URL(page.url());
    if (url.origin !== bank || url.pathname !== "/transactions/overview") {
      return signInRequired();
    }

    await page.bringToFront();
    const menu = await findLocalTransactionMenu(page, reference);
    if (!menu) {
      return res.status(404).json({
        code: "BANK_TRANSACTION_NOT_VISIBLE",
        error: "The requested transaction is not visible in the open account history.",
        bankMateReferenceNumber: reference,
        pagePath: url.pathname,
      });
    }
    await menu.waitFor({ state: "visible", timeout: 10000 });
    const printOption = page.getByText("Print to PDF", { exact: true }).filter({ visible: true });
    stage = "open-print-menu";
    if (await printOption.isVisible()) {
      await page.keyboard.press("Escape");
      await printOption.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
    }
    await menu.click({ timeout: 5000 });
    await printOption.waitFor({ state: "visible", timeout: 5000 });
    const popupResult = page.waitForEvent("popup", { timeout: 15000 })
      .then((popup) => ({ popup }), (error) => ({ error }));
    stage = "click-print-option";
    let result;
    try {
      await printOption.click({ timeout: 1500 });
    } catch (error) {
      // A successful click can detach the menu option before Playwright reports
      // completion. Prefer an already-opened popup over retrying the vanished item.
      result = await Promise.race([
        popupResult,
        page.waitForTimeout(750).then(() => null),
      ]);
      if (result?.popup) {
        // Continue below with the popup produced by the first click.
      } else {
        if (!(await printOption.isVisible())) {
          await menu.click({ timeout: 5000 });
        }
        const livePrintOption = page.getByText("Print to PDF", { exact: true }).filter({ visible: true }).first();
        await livePrintOption.waitFor({ state: "visible", timeout: 5000 });
        // Invoke the verified option directly. This bypasses the bank's
        // transparent transition layer and its browser hit-testing entirely.
        await livePrintOption.evaluate((element) => element.click());
      }
    }
    stage = "wait-for-proof-popup";
    result ??= await popupResult;
    if (result.error) throw result.error;
    proof = result.popup;
    stage = "verify-proof-reference";
    const statement = proof.getByText("PROOF OF PAYMENT", { exact: true });
    const bankError = proof.getByText("We are having problems displaying this page.", { exact: true });
    await statement.or(bankError).first().waitFor({ timeout: 15000 });
    const proofUrl = new URL(proof.url());
    if (proofUrl.origin === bank && proofUrl.pathname.toLowerCase() === "/error.html") {
      return res.status(502).json({
        code: "BANK_PRINT_PAGE_ERROR",
        error: "Aruba Bank could not display the payment proof.",
      });
    }
    if (proofUrl.origin !== bank || proofUrl.pathname !== "/transactions/printstatements") {
      return res.status(502).json({ error: "The bank opened an unexpected page instead of the payment proof." });
    }
    await proof.getByText(reference, { exact: true }).waitFor({ timeout: 10000 });
    const details = extractProofDetailsFromText(await proof.locator("body").innerText());
    if (details.referenceNumber !== reference) {
      return res.status(422).json({ error: "The proof did not match the requested reference." });
    }
    return res.json({ bankMateReferenceNumber: reference, ...details });
  } catch (error) {
    if (error.name === "TimeoutError") {
      const clickBlockedBy = stage === "click-print-option"
        ? [
          [/intercepts pointer events/i, "another-element"],
          [/element is not enabled/i, "disabled-option"],
          [/element is not stable/i, "moving-option"],
          [/outside of the viewport/i, "offscreen-option"],
          [/element is not visible/i, "hidden-option"],
        ].find(([pattern]) => pattern.test(error.message))?.[1] ?? "unknown"
        : undefined;
      return res.status(422).json({
        error: "Could not open the payment proof.",
        stage,
        clickBlockedBy,
        browserError: error.message.split("\n")[0],
      });
    }
    throw error;
  } finally {
    await proof?.close().catch(() => {});
    localProofBusy = false;
  }
}

router.get("/transactionproof/details", async (req, res) => {
  try {
    const {
      org_uuid,
      ab_login_uuid,
      overviewId,
      transactionDetailRefId,
      bankMateReferenceNumber,
      referenceNumber,
    } = req.query;

    if (!org_uuid || !ab_login_uuid) {
      return res.status(400).json({ error: "Missing org_uuid or ab_login_uuid" });
    }

    const { cookie, accountId } = await getLoginDetails(org_uuid, ab_login_uuid);

    if (process.env.AB_PROOF_BROWSER === "1") {
      return await handleLocalPaymentProof(res, org_uuid, ab_login_uuid, bankMateReferenceNumber);
    }

    let resolvedOverviewId = overviewId;
    let matchedTransaction = null;

    if (!resolvedOverviewId) {
      const match = await findTransactionMatch(cookie, accountId, [
        { field: "transactionDetailRefId", value: transactionDetailRefId },
        { field: "bankMateReferenceNumber", value: bankMateReferenceNumber },
        { field: "referenceNumber", value: referenceNumber },
      ]);

      if (!match) {
        return res.status(404).json({
          error: "Transaction not found",
          searchedBy: {
            transactionDetailRefId: transactionDetailRefId || null,
            bankMateReferenceNumber: bankMateReferenceNumber || null,
            referenceNumber: referenceNumber || null,
          },
        });
      }

      matchedTransaction = match.transaction;
      resolvedOverviewId = extractTransactionOverviewId(matchedTransaction);

      if (!resolvedOverviewId && !matchedTransaction.bankMateReferenceNumber) {
        return res.status(422).json({
          error: "Matched transaction, but no overviewId was present in the transaction response.",
          pageNumber: match.pageNumber,
          matchedTransaction,
        });
      }
    }

    const rowReference = matchedTransaction?.bankMateReferenceNumber || bankMateReferenceNumber;
    const proof = await extractTransactionProofDetails(
      cookie,
      overviewId || (rowReference ? accountId : resolvedOverviewId),
      rowReference
    );

    if (!proof.rawText?.trim()) {
      return res.status(422).json({
        error: "The bank browser did not render the requested payment proof.",
        overviewId: resolvedOverviewId,
        matchedTransaction,
        diagnostics: proof.diagnostics,
      });
    }
    if (rowReference && !proof.rawText.split(/\s+/).includes(rowReference)) {
      return res.status(422).json({ error: "The proof page did not contain the matched transaction reference." });
    }

    res.json({
      overviewId: resolvedOverviewId,
      matchedTransaction,
      details: proof.details,
      rawText: proof.rawText,
      diagnostics: proof.diagnostics,
    });
  } catch (err) {
    console.error("❌ Error in /transactionproof/details:", err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get("/verificationtoken", async (_, res) => {
  try {
    const token = await getVerificationToken();
    res.json({ token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/portfolio", async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid: requestedUuid } = req.query;
    const ab_login_uuid = await resolveBankConnection(org_uuid, requestedUuid, undefined, req.query.entity_uuid);
    if (!ab_login_uuid) return res.status(404).json({ error: "Connect an Aruba Bank account first." });
    const { cookie } = await getLoginDetails(org_uuid, ab_login_uuid, { requireAccount: false });
    const data = await getPortfolios(cookie);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});




function maybeDecrypt(value) {
  if (typeof value !== "string") return value;
  if (value.startsWith("shell#lang=") || value.includes(";")) return value; // likely already plaintext
  return decrypt(value);
}

async function switchBankPortfolio(cookie, portfolioId, expectedAccountNumber) {
  const bankOrigin = "https://onlinebank.arubabank.com";
  const portfolioUrl = bankOrigin + "/api/v2/general/portfolio";
  const overviewUrl = bankOrigin + "/api/v2/JSSTBAccounts/getaccountoverview";
  const signal = AbortSignal.timeout(18000);
  const { portfolios = [] } = await getPortfolios(cookie, signal);
  const target = portfolios.find(portfolio => portfolio.id === portfolioId);
  const jar = new CookieJar();
  for (const pair of cookie.split(";")) {
    if (pair.trim()) await jar.setCookie(pair.trim() + "; Path=/; Secure", bankOrigin, { ignoreError: true });
  }
  const bank = wrapper(axios.create({ jar, headers: client.defaults.headers }));
  const freshToken = await getVerificationToken(undefined, signal, bank);
  const response = await bank.put(portfolioUrl, { portfolioId }, {
    signal,
    headers: { __requestverificationtoken: freshToken, Accept: "application/json, text/plain, */*" },
  });
  if (isBankFeedSessionExpired({ response })) throw new BankFeedSessionExpired();
  const confirmationDeadline = Date.now() + (expectedAccountNumber ? 45000 : 0);
  let confirmedOverview;
  do {
    const remainingMs = confirmationDeadline - Date.now();
    const confirmationSignal = expectedAccountNumber
      ? AbortSignal.timeout(Math.max(1, Math.min(8000, remainingMs)))
      : signal;
    try {
      const config = { signal: confirmationSignal, headers: { "Cache-Control": "no-cache" } };
      const selection = await bank.get(portfolioUrl, config);
      if (isBankFeedSessionExpired({ response: selection })) throw new BankFeedSessionExpired();
      const active = selection.data?.portfolios?.find(portfolio => portfolio.isSelected === true);
      const sameIdentity = target && active && active.name === target.name && active.portfolioType === target.portfolioType
        && portfolios.filter(portfolio => portfolio.name === target.name && portfolio.portfolioType === target.portfolioType).length === 1;
      if (active?.id === portfolioId || sameIdentity) {
        const overview = await bank.get(overviewUrl, config);
        if (isBankFeedSessionExpired({ response: overview })) throw new BankFeedSessionExpired();
        const products = overview.data?.portfolios?.[0]?.products || [];
        if (!expectedAccountNumber || products.some(product =>
          product.accountId && String(product.accountNumber ?? "").replace(/[\s-]/g, "") === expectedAccountNumber)) {
          confirmedOverview = overview.data;
          break;
        }
      }
    } catch (error) {
      const status = error?.response?.status;
      const retryable = status >= 500 || status === 429 || error?.code === "ERR_CANCELED" || error?.code === "ECONNABORTED";
      if (!expectedAccountNumber || !retryable || isBankFeedSessionExpired(error)) throw error;
    }
    const waitMs = Math.min(2000, confirmationDeadline - Date.now());
    if (waitMs <= 0) break;
    await new Promise(resolve => setTimeout(resolve, waitMs));
  } while (Date.now() < confirmationDeadline);
  return { updated: Boolean(confirmedOverview), overview: confirmedOverview, cookie: await jar.getCookieString(overviewUrl) };
}

router.post("/portfolio", async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid: requestedUuid } = req.query;
    const ab_login_uuid = await resolveBankConnection(org_uuid, requestedUuid, undefined, req.query.entity_uuid);
    if (!ab_login_uuid) return res.status(404).json({ error: "Connect an Aruba Bank account first." });
    const { portfolioId } = req.body;

    if (typeof portfolioId !== "string" || !portfolioId.trim() || portfolioId.length > 2048) {
      return res.status(400).json({ error: "Missing required fields." });
    }

    const { cookie, storedCookie } = await getLoginDetails(org_uuid, ab_login_uuid, { requireAccount: false });
    const switched = await switchBankPortfolio(cookie, portfolioId);

    if (switched.updated) {
      const accountId = extractPrimaryAccountId(switched.overview);
      const update = { accountId };
      if (switched.cookie && switched.cookie !== cookie) update.cookie = encrypt(switched.cookie);
      const { data, error } = await supabase.from("ab_login_details")
        .update(update).match({ org_uuid, ab_login_uuid, cookie: storedCookie })
        .select("ab_login_uuid").maybeSingle();
      if (error) throw error;
      if (!data) return res.status(409).json({ error: "Bank connection changed during the portfolio switch." });
      res.json({ updated: true });
    } else {
      res.json({ message: "Portfolio switch called but not confirmed updated.", updated: false });
    }
  } catch (err) {
    console.error("❌ Error in /portfolio:", err.message);

    if (err.response?.data) {
      res.status(500).json({ error: "Switch failed", detail: err.response.data });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});


const transferHandler = async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid } = req.query;
    const transferPayload = req.body;

    if (!org_uuid || !ab_login_uuid || !transferPayload) {
      return res.status(400).json({ error: "Missing required fields." });
    }

    // 🔐 Get decrypted cookie and token
    const { cookie } = await getLoginDetails(org_uuid, ab_login_uuid);

    // 🔄 Get fresh request verification token using cookie
    const freshToken = await getVerificationToken(cookie);

    const headers = {
      "Content-Type": "application/json",
      Cookie: cookie,
      __requestverificationtoken: freshToken,
      Accept: "application/json, text/plain, */*",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      DNT: "1",
      Referer: "https://onlinebank.arubabank.com/transfers/internal",
      Origin: "https://onlinebank.arubabank.com",
    };

    const response = await axios.post(
      "https://onlinebank.arubabank.com/api/v2/transfers/submit",
      transferPayload,
      { headers }
    );

    res.json({ message: "Transfer submitted successfully.", response: response.data });
  } catch (err) {
    console.error("❌ Error in /transfer:", err.message);

    if (err.response?.data) {
      res.status(500).json({ error: "Transfer failed", detail: err.response.data });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
};

function responseForBill(data) {
  if (typeof data === "string") {
    const value = data.trim();
    return /^</.test(value) ? { format: "HTML", message: "The bank returned a non-JSON response." } : { message: value.slice(0, 1500) };
  }
  const invalid = /token|cookie|password|passcode|otp|secret|challenge|authorization/i;
  const truncated = { message: "Bank response exceeded the record limit." };
  if (data === undefined) return null;
  const serialized = JSON.stringify(data, (key, value) => invalid.test(key) ? undefined : value);
  return serialized && serialized.length > 24000 ? truncated : serialized ? JSON.parse(serialized) : null;
}

function isInternalBeneficiary(payload, accountNumber, beneficiaryName) {
  const normalize = value => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const pending = [payload];
  for (let visited = 0; pending.length && visited < 10000; visited++) {
    const row = pending.pop();
    if (!row || typeof row !== "object") continue;
    if (!Array.isArray(row)) {
      const number = row.beneficiaryAccountNumber ?? row.accountNumber ?? row.bankAccountNumber;
      const name = row.beneficiaryName ?? row.name ?? row.accountName ?? row.displayName ?? row.fullName;
      const bankName = normalize(row.bankName ?? row.bank?.name);
      const transferType = row.transferRequestType;
      const internal = transferType == null ? ["ARUBABANK","ARUBABANKNV"].includes(bankName) : String(transferType) === "1";
      if (internal && normalize(number) === normalize(accountNumber) && normalize(name) === normalize(beneficiaryName)) return true;
    }
    for (const value of Object.values(row)) {
      if (value && typeof value === "object") pending.push(value);
    }
  }
  return false;
}

function setarBillPayment(billNumber) {
  const reference = /^(\d{8})-(\d{8,9})$/.exec(billNumber ?? "");
  if (!reference) return null;
  const [, customerAccount, invoice] = reference;
  const billPayeeId = "3a36aa80-47c9-476c-b8e3-a6b26794e7da";
  return {
    bicCode: "ARUBAWAX",
    beneficiaryBankCountry: "AW",
    transferRequestType: 3,
    billPayeeFieldsValue: reference[0],
    addressType: "BillPayee",
    extensionData: JSON.stringify([
      {
        id: "206", attributeId: "d72ab458-7857-4cc9-821f-197c68904aa2", billPayeeId,
        name: "206_1", displayName: "Account number", sample: "12345678",
        instructions: "^[0-9]{8}$", type: "-", value: customerAccount,
      },
      {
        id: "206", attributeId: "86ab695c-211c-484a-845f-ea9270e12a36", billPayeeId,
        name: "206_2", displayName: "Invoice number", sample: "123456789",
        instructions: "^[0-9]{8,9}$", type: null, value: invoice,
      },
    ]),
  };
}

router.get("/bills/transfer-status", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const org = req.query.org_uuid;
  const billId = req.query.bill;
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (typeof org !== "string" || typeof billId !== "string" || !uuid.test(org) || !uuid.test(billId)) {
    return res.status(400).json({ error: "Select a valid bill." });
  }
  const authorization = req.get("Authorization");
  const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return res.status(401).json({ error: "Sign in again to use AB Connect." });
  const userDb = createClient(SUPABASE_URL, process.env.SUPABASE_ANON_KEY || SUPABASE_KEY, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  try {
    const { data: { user }, error: authError } = await userDb.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: "Sign in again to use AB Connect." });
    const { data: attempt, error } = await userDb.from("bill_bank_transfer_submissions")
      .select("entity_uuid,source_account_number,beneficiary_account_number,amount,currency,description,bank_response")
      .eq("org_uuid", org).eq("bill_uuid", billId).maybeSingle();
    if (error || !attempt) return res.status(error ? 503 : 404).json({ error: "Could not load the saved bill transfer." });

    const { data: link, error: linkError } = await userDb.from("bank_feed_linked_accounts")
      .select("account_uuid,ab_login_uuid,portfolio_name")
      .eq("org_uuid", org).eq("currency", attempt.currency)
      .eq("bank_account_number", attempt.source_account_number).maybeSingle();
    if (linkError || !link) return res.status(linkError ? 503 : 409).json({ error: "Could not verify the linked source account." });
    const { data: ledger, error: ledgerError } = await userDb.from("accounts").select("qbo_account_uuid")
      .eq("org_uuid", org).eq("entity_uuid", attempt.entity_uuid).eq("qbo_account_uuid", link.account_uuid)
      .eq("status", "ACTIVE").eq("pos_concept", "BANK").maybeSingle();
    if (ledgerError || !ledger) return res.status(ledgerError ? 503 : 409).json({ error: "Could not verify this bill’s bank account." });

    const { cookie } = await getLoginDetails(org, link.ab_login_uuid, { requireAccount: false });
    const origin = "https://onlinebank.arubabank.com";
    const jar = new CookieJar();
    for (const pair of cookie.split(";")) {
      if (pair.trim()) await jar.setCookie(pair.trim() + "; Path=/; Secure", origin, { ignoreError: true });
    }
    const bank = wrapper(axios.create({ jar, headers: client.defaults.headers, maxRedirects: 0 }));
    const signal = AbortSignal.timeout(20000);
    const { data: selection } = await bank.get(origin + "/api/v2/general/portfolio", { signal });
    const portfolios = Array.isArray(selection?.portfolios) ? selection.portfolios : [];
    const matches = portfolios.filter(item => item.name === link.portfolio_name);
    const portfolio = matches.length === 1 ? matches[0] : null;
    if (!portfolio?.id) {
      return res.status(409).json({ error: "Could not uniquely identify the portfolio for this transfer." });
    }
    const verification = await getVerificationToken(undefined, signal, bank);
    const response = await bank.get(origin + "/api/v2/basket/payments", {
      params: { portfolioId: portfolio.id }, signal,
      headers: { __requestverificationtoken: verification, Referer: origin + "/transfers/basket" },
    });
    if (isBankFeedSessionExpired({ response }) || response.data?.loginErrorMessage) throw new BankFeedSessionExpired();
    const { initiatedPayments, errorCode, errorDescription, errorMessageGlobalCheck } = response.data ?? {};
    if (!Array.isArray(initiatedPayments) || errorCode || errorDescription || errorMessageGlobalCheck) {
      return res.status(502).json({ error: "Aruba Bank could not confirm the pending transfers." });
    }

    const normalize = value => String(value ?? "").trim().toUpperCase();
    const savedId = attempt.bank_response?.paymentId;
    const reference = normalize(attempt.description);
    const payments = initiatedPayments.filter(payment =>
      normalize(payment?.accountFrom) === attempt.source_account_number
      && normalize(payment.beneficiaryAccountNumber) === attempt.beneficiary_account_number
      && payment.amount?.currencyCode === attempt.currency
      && Number(payment.amount.amount) === Number(attempt.amount)
      && (savedId ? payment.id === savedId
        : reference && [reference, "6-" + reference].includes(normalize(payment.description))));
    if (payments.length !== 1) {
      return res.json({ status: payments.length ? "MULTIPLE_MATCHES" : "NOT_FOUND" });
    }
    const payment = payments[0];
    return res.json({
      status: payment.canBeApproved === true || Number(payment.numberOfApprovalsRemaining) > 0 ? "AWAITING_APPROVAL" : "IN_BASKET",
      reference: payment.bankMateReferenceNumber || payment.description || null,
    });
  } catch (error) {
    if (isBankFeedSessionExpired(error)) return res.status(401).json({ error: "Sign in to Aruba Bank again." });
    return res.status(502).json({ error: "Could not check the Aruba Bank basket." });
  }
});

router.post("/bills/transaction", async (req, res) => {
  const org = req.query.org_uuid;
  const { billId, source, beneficiaryAccountNumber, amount, description, reviewedPortfolio, reviewedAccountUuid } = req.body ?? {};
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (typeof billId !== "string" || !uuid.test(billId) || typeof source !== "string" || !/^\d{5,32}$/.test(source)
    || typeof beneficiaryAccountNumber !== "string" || !/^\d{4,32}$/.test(beneficiaryAccountNumber)
    || typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || Number(amount.toFixed(2)) !== amount
    || typeof description !== "string" || !description.trim() || description.length > 100) {
    return res.status(400).json({ error: "Review the source, beneficiary, full bill balance, and payment description." });
  }
  const authorization = req.get("Authorization");
  const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return res.status(401).json({ error: "Sign in again to use AB Connect." });
  const userDb = createClient(SUPABASE_URL, process.env.SUPABASE_ANON_KEY || SUPABASE_KEY, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let reserved = false;
  let bankHttpStatus = null;
  let bankResponse = null;
  try {
    const [session, entitlement, billResult] = await Promise.all([
      userDb.auth.getUser(token),
      userDb.rpc("workspace_procurement_enabled"),
      userDb.from("bills").select("entity_uuid,supplier_uuid,bill_number,bill_status,currency_code,balance_due")
        .eq("org_uuid", org).eq("bill_uuid", billId).maybeSingle(),
    ]);
    const user = session.data.user;
    const bill = billResult.data;
    if (!user || entitlement.data !== true || billResult.error || !bill) {
      return res.status(403).json({ error: "You do not have access to submit a bank transfer for this bill." });
    }
    if (bill.bill_status !== "OPEN" || bill.currency_code !== "AWG" || Number(bill.balance_due) !== amount) {
      return res.status(409).json({ error: "The bill must be open and its AWG balance must match the reviewed amount." });
    }
    const { data: account, error: accountError } = await userDb.from("bank_feed_linked_accounts")
      .select("ab_login_uuid,portfolio_name,account_uuid").eq("org_uuid", org).eq("currency", "AWG")
      .eq("bank_account_number", source).maybeSingle();
    if (accountError || !account) return res.status(409).json({ error: "Choose a linked AWG bank source account." });
    if ((reviewedPortfolio !== undefined || reviewedAccountUuid !== undefined)
        && (reviewedPortfolio !== account.portfolio_name || reviewedAccountUuid !== account.account_uuid)) {
      return res.status(409).json({ error: "The reviewed portfolio or QuickBooks account changed. Review the transfer again." });
    }
    const [{ data: ledger }, { data: beneficiary }, { data: previous, error: historyError }] = await Promise.all([
      userDb.from("accounts").select("qbo_account_uuid").eq("org_uuid", org).eq("entity_uuid", bill.entity_uuid)
        .eq("qbo_account_uuid", account.account_uuid).eq("status", "ACTIVE").eq("pos_concept", "BANK").maybeSingle(),
      userDb.from("vendor_bank_beneficiaries").select("beneficiary_name").eq("org_uuid", org)
        .eq("entity_uuid", bill.entity_uuid).eq("vendor_uuid", bill.supplier_uuid).eq("ab_login_uuid", account.ab_login_uuid)
        .eq("portfolio_name", account.portfolio_name).eq("beneficiary_account_number", beneficiaryAccountNumber).maybeSingle(),
      userDb.from("bill_bank_transfer_submissions").select("status").eq("org_uuid", org).eq("bill_uuid", billId).maybeSingle(),
    ]);
    if (historyError) return res.status(503).json({ error: "The previous bill transfer status could not be checked." });
    if (previous) return res.status(409).json({ error: "This bill already has a bank submission. Review its saved result before taking further action." });
    if (!ledger || !beneficiary || source === beneficiaryAccountNumber) {
      return res.status(409).json({ error: "Choose a bank source for this entity and a linked beneficiary for the vendor." });
    }

    const isSetar = beneficiaryAccountNumber === "1923135" && /^SETAR$/i.test(beneficiary.beneficiary_name.trim());
    const billPayee = isSetar ? setarBillPayment(bill.bill_number) : null;
    if (isSetar && !billPayee) {
      return res.status(409).json({ error: "Use the SETAR customer account number and invoice number as the bill number." });
    }
    const { cookie } = await getLoginDetails(org, account.ab_login_uuid, { requireAccount: false });
    const origin = "https://onlinebank.arubabank.com";
    const transferJar = new CookieJar();
    for (const pair of cookie.split(";")) {
      if (pair.trim()) await transferJar.setCookie(pair.trim() + "; Path=/; Secure", origin, { ignoreError: true });
    }
    const bank = wrapper(axios.create({ jar: transferJar, headers: client.defaults.headers, maxRedirects: 0 }));
    const signal = AbortSignal.timeout(20000);
    const verification = await getVerificationToken(undefined, signal, bank);
    const [selection, overview, beneficiaries] = await Promise.all([
      bank.get(origin + "/api/v2/general/portfolio", { signal }),
      bank.get(origin + "/api/v2/JSSTBAccounts/getaccountoverview", { signal }),
      billPayee ? null : bank.get(origin + "/api/v2/transfers/toaccounts/beneficiaries", { signal, headers: { __requestverificationtoken: verification } }),
    ]);
    const active = selection.data?.portfolios?.find(item => item.isSelected === true);
    const products = overview.data?.portfolios?.[0]?.products || [];
    if (active?.name !== account.portfolio_name || !products.some(item =>
      String(item.accountNumber ?? "").replace(/[\s-]/g, "") === source)) {
      return res.status(409).json({ error: "Switch to the source account’s portfolio in AB Connect and try again." });
    }
    if (!billPayee && !isInternalBeneficiary(beneficiaries.data, beneficiaryAccountNumber, beneficiary.beneficiary_name)) {
      return res.status(409).json({ error: "Aruba Bank did not verify this recipient as an internal beneficiary in the active portfolio." });
    }

    const { data: claimed, error: claimError } = await supabase.rpc("claim_bill_bank_transfer", {
      p_bill: billId, p_org: org, p_actor: user.id, p_source: source, p_beneficiary: beneficiaryAccountNumber,
      p_name: beneficiary.beneficiary_name, p_description: description.trim(), p_amount: amount,
    });
    if (claimError) return res.status(503).json({ error: "The bank submission could not be reserved." });
    if (claimed !== true) return res.status(409).json({ error: "The bill changed, a bank job is active, or a submission already exists. Refresh before proceeding." });
    reserved = true;

    const response = await bank.post(origin + "/api/v2/transfers/submit", {
      beneficiaryAccountNumber, beneficiaryName: beneficiary.beneficiary_name,
      transferRequestType: 1, ...billPayee, description: description.trim(), paymentReference: null,
      amount, currency: "AWG", accountFrom: source, paymentDate: new Date().toISOString(),
      orderRef: null, editId: null, pageType: "Payments", tZ: 240,
      isRecurringPayment: false, recurringPaymentPeriod: null, term: "1",
      recurringTimes: null, endDate: null, saveBeneficiaryAddress: false,
    }, {
      signal: AbortSignal.timeout(20000), validateStatus: () => true,
      headers: { __requestverificationtoken: verification, Referer: origin + (billPayee ? "/transfers" : "/transfers/internal") },
    });
    bankHttpStatus = response.status;
    bankResponse = responseForBill(response.data);
    const initiated = billPayee && Array.isArray(response.data?.initiatedPayments)
      ? response.data.initiatedPayments.find(payment =>
        payment?.status === "BillPayment" && typeof payment.id === "string" && payment.id
        && payment.accountFrom === source && payment.beneficiaryAccountNumber === beneficiaryAccountNumber
        && payment.amount?.currencyCode === "AWG" && Number(payment.amount.amount) === amount)
      : null;
    if (initiated) {
      bankResponse = {
        paymentId: initiated.id,
        description: initiated.description,
        bankMateReferenceNumber: initiated.bankMateReferenceNumber || null,
        numberOfApprovalsRemaining: initiated.numberOfApprovalsRemaining,
      };
    } else if (billPayee) {
      bankResponse = {
        errorCode: response.data?.errorCode ?? null,
        errorDescription: response.data?.errorDescription ?? null,
      };
    }
    const received = response.status >= 200 && response.status < 300 && (!billPayee || initiated);
    const status = received ? "RESPONSE_RECEIVED" : "OUTCOME_UNKNOWN";
    const { error } = await supabase.from("bill_bank_transfer_submissions").update({
      status, bank_http_status: bankHttpStatus, bank_response: bankResponse,
      finished_at: new Date().toISOString(),
    }).eq("org_uuid", org).eq("bill_uuid", billId).eq("status", "SENDING");
    if (error) throw error;
    return res.status(200).json({ status });
  } catch (error) {
    if (reserved) {
      await supabase.from("bill_bank_transfer_submissions").update({
        status: "OUTCOME_UNKNOWN", bank_http_status: bankHttpStatus ?? error?.response?.status ?? null,
        bank_response: bankResponse ?? responseForBill(error?.response?.data), finished_at: new Date().toISOString(),
      }).eq("org_uuid", org).eq("bill_uuid", billId).eq("status", "SENDING");
      return res.status(502).json({ error: "The bank outcome could not be confirmed. Check Aruba Bank and the saved bill response before proceeding." });
    }
    if (isBankFeedSessionExpired(error)) return res.status(401).json({ error: "Sign in to Aruba Bank again." });
    return res.status(502).json({ error: "Could not verify the bank transfer details. No request was sent." });
  }
});

router.post("/transfer", transferHandler);
router.post("/transaction", transferHandler);

async function searchBankTransactions({ cookie, accountId, bankAccountNumber, startDate, endDate, transactionType, cursor, scheduled = false }) {
  const signal = AbortSignal.timeout(25000);
  const bankOrigin = "https://onlinebank.arubabank.com";
  const searchJar = new CookieJar();
  for (const pair of cookie.split(";")) {
    if (pair.trim()) await searchJar.setCookie(pair.trim() + "; Path=/; Secure", bankOrigin, { ignoreError: true });
  }
  const bank = wrapper(axios.create({ jar: searchJar, headers: client.defaults.headers }));
  let verificationToken;
  try {
    verificationToken = await getVerificationToken(undefined, signal, bank);
  } catch (error) {
    if (isBankFeedSessionExpired(error)) throw error;
    const status = error?.response?.status;
    throw new FeedError(Number.isInteger(status)
      ? "Could not load the Aruba Bank transaction verification page (HTTP " + status + ")."
      : "Could not load the Aruba Bank transaction verification page.");
  }
  if (bankAccountNumber) {
    let overview;
    try {
      overview = await bank.get(bankOrigin + "/api/v2/JSSTBAccounts/getaccountoverview", {
        signal, headers: { "Cache-Control": "no-cache" },
      });
    } catch (error) {
      if (!scheduled || isBankFeedSessionExpired(error)) throw error;
      const status = error?.response?.status;
      throw new FeedError(Number.isInteger(status)
        ? "Could not verify the active Aruba Bank account (HTTP " + status + ")."
        : "Could not verify the active Aruba Bank account.");
    }
    if (isBankFeedSessionExpired({ response: overview })) throw new BankFeedSessionExpired();
    const account = (overview.data?.portfolios?.[0]?.products || []).find(item =>
      String(item.accountNumber ?? "").replace(/[\s-]/g, "") === bankAccountNumber);
    if (!account?.accountId) throw new FeedError("The linked bank account is no longer available in the active portfolio.");
    accountId = account.accountId;
  }
  const response = await bank.post(
    "https://onlinebank.arubabank.com/api/v2/transactionsearch/transactions",
    {
      accountNumber: accountId, startDate, endDate, transactionType, cursor,
      counterpartyName: "", description: "", transactionCode: "",
      minAmount: { amount: null, currencyCode: "AWG" }, maxAmount: { amount: null, currencyCode: "AWG" },
    },
    {
      signal,
      headers: {
        __requestverificationtoken: verificationToken, Accept: "application/json, text/plain, */*",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      },
    },
  ).catch(error => {
    if (!scheduled || isBankFeedSessionExpired(error)) throw error;
    const status = error?.response?.status;
    const context = " for " + startDate.slice(0, 10) + " to " + endDate.slice(0, 10) + " at cursor " + cursor;
    throw new FeedError(Number.isInteger(status)
      ? "Aruba Bank transaction search returned HTTP " + status + context + "."
      : "Aruba Bank transaction search failed" + context + ".");
  });
  if (isBankFeedSessionExpired({ response })) throw new BankFeedSessionExpired();
  return response.data;
}

async function loadBankFeedAccount({ cookie, accountId }) {
  const overview = await getAccountOverview(cookie, AbortSignal.timeout(25000));
  const account = (overview?.portfolios || []).flatMap(portfolio => portfolio.products || [])
    .find(product => String(product.accountId) === String(accountId));
  const number = String(account?.accountNumber || "").replace(/[\s-]/g, "");
  const accountNumber = /^\d+$/.test(number) ? number : /^\d+$/.test(String(accountId)) ? String(accountId) : null;
  return {
    id: accountNumber || String(accountId),
    number: accountNumber,
    name: account?.accountName || account?.displayName || account?.name || "Bank account",
    lastFour: accountNumber && accountNumber.length >= 4 ? accountNumber.slice(-4) : null,
  };
}

cron.schedule("* * * * *", createBankFeedWorker({
  supabase,
  async resolveConnection(orgUuid, sourceAccountNumber) {
    if (!sourceAccountNumber) return resolveBankConnection(orgUuid, undefined, "automatic");
    const { data: mapping, error } = await supabase.from("bank_feed_linked_accounts")
      .select("entity_uuid").eq("org_uuid", orgUuid).eq("bank_account_number", sourceAccountNumber).maybeSingle();
    if (error || !mapping?.entity_uuid) throw new FeedError("The scheduled bank account needs a unique entity mapping.");
    return resolveBankConnection(orgUuid, undefined, "automatic", mapping.entity_uuid);
  },
  loadTargets: async function* (orgUuid, sourceAccountNumber, connectionUuid) {
    if (!connectionUuid) throw new BankFeedSessionExpired();
    const connection = await getLoginDetails(orgUuid, connectionUuid, { requireAccount: false, purpose: "automatic" });
    const { data: mappings, error } = await supabase.from("bank_feed_account_mappings")
      .select("ab_login_uuid,bank_account_number,portfolio_name,currency,account_uuid")
      .eq("org_uuid", orgUuid).order("bank_account_number");
    if (error) throw new FeedError("Could not load mapped Bank Feed accounts.");
    let selectedNumbers = sourceAccountNumber ? [sourceAccountNumber] : null;
    if (!sourceAccountNumber) {
      let query = supabase.from("bank_feed_schedules")
        .select("source_account_numbers").eq("org_uuid", orgUuid);
      if (sourceAccountNumber === null) query = query.eq("source_account_number", "");
      const { data: schedule, error: scheduleError } = await query.maybeSingle();
      if (scheduleError) throw new FeedError("Could not load the automatic import accounts.");
      selectedNumbers = schedule?.source_account_numbers;
    }
    if (!sourceAccountNumber) {
      const { data: automatic, error: automaticError } = await supabase.from(bankSessionTable("automatic"))
        .select("entity_uuid").eq("org_uuid", orgUuid).eq("ab_login_uuid", connectionUuid).single();
      const { count, error: countError } = await supabase.from("ab_login_details")
        .select("ab_login_uuid", { count: "exact", head: true }).eq("org_uuid", orgUuid);
      if (automaticError || countError || count > 1) throw new FeedError("Choose a bank account for this legacy schedule before running it.");
      if (mappings.length) {
        const { data: linked, error: linkedError } = await supabase.from("bank_feed_linked_accounts")
          .select("bank_account_number").eq("org_uuid", orgUuid).eq("entity_uuid", automatic.entity_uuid);
        if (linkedError || (linked ?? []).length !== mappings.length) {
          throw new FeedError("Choose a bank account in the automatic login’s entity before running this legacy schedule.");
        }
      }
    }
    const sources = Array.isArray(selectedNumbers)
      ? mappings.filter(mapping => selectedNumbers.includes(mapping.bank_account_number))
      : mappings;
    if (Array.isArray(selectedNumbers) && sources.length !== selectedNumbers.length) {
      throw new FeedError("A selected automatic import account is no longer linked.");
    }
    if (mappings.length && !sources.length) throw new FeedError("Select a linked Bank account in Auto sync settings.");
    if (!mappings.length) {
      if (!connection.accountId) throw new FeedError("Select an Aruba Bank account to import.");
      yield { connection, account: await loadBankFeedAccount(connection) };
      return;
    }

    const accountNumber = product => String(product.accountNumber || "").replace(/[\s-]/g, "");
    for (const mapping of sources) {
      const { data: ledgerAccount, error: ledgerError } = await supabase.from("bank_feed_linked_accounts")
        .select("account_uuid").eq("org_uuid", orgUuid).eq("ab_login_uuid", mapping.ab_login_uuid)
        .eq("bank_account_number", mapping.bank_account_number).maybeSingle();
      if (ledgerError || ledgerAccount?.account_uuid !== mapping.account_uuid) {
        throw new FeedError("The mapped ledger account must be an active Bank account.");
      }
      let { cookie } = await getLoginDetails(orgUuid, connectionUuid, { requireAccount: false, purpose: "automatic" });
      const overview = await getAccountOverview(cookie, AbortSignal.timeout(25000));
      let product = (overview?.portfolios?.[0]?.products || [])
        .find(item => accountNumber(item) === mapping.bank_account_number);
      if (!product?.accountId) {
        const { portfolios = [] } = await getPortfolios(cookie, AbortSignal.timeout(25000));
        const matches = portfolios.filter(portfolio => portfolio.name === mapping.portfolio_name);
        if (matches.length !== 1 || !matches[0].id) {
          throw new FeedError("The mapped Aruba Bank portfolio is unavailable or ambiguous.");
        }
        let switched;
        try {
          switched = await switchBankPortfolio(cookie, matches[0].id, mapping.bank_account_number);
        } catch (error) {
          if (isBankFeedSessionExpired(error)) throw error;
          const status = error?.response?.status;
          throw new FeedError(Number.isInteger(status)
            ? "Aruba Bank could not switch portfolios (HTTP " + status + ")."
            : "Could not switch to the mapped Aruba Bank portfolio.");
        }
        if (!switched.updated) throw new FeedError("Aruba Bank did not confirm the selected portfolio and account within 45 seconds.");
        cookie = switched.cookie || cookie;
        product = (switched.overview?.portfolios?.[0]?.products || [])
          .find(item => accountNumber(item) === mapping.bank_account_number);
      }
      if (!product?.accountId) throw new FeedError("The mapped Aruba Bank account is unavailable in its portfolio.");
      yield {
        connection: { cookie, accountId: product.accountId, bankAccountNumber: mapping.bank_account_number },
        account: {
          id: mapping.bank_account_number, number: mapping.bank_account_number,
          name: product.accountName || product.displayName || "Bank account",
          lastFour: mapping.bank_account_number.slice(-4), currency: mapping.currency,
        },
      };
    }
  },
  search: request => searchBankTransactions({ ...request, scheduled: true }),
}));

router.post("/searchtransactions", async (req, res) => {
  const notifySync = req.query.bankFeedSync === "true";
  let connectionId = null;
  try {
    const { org_uuid, ab_login_uuid: requestedUuid, transactionType = "0", includeAccount, bankAccountNumber } = req.query;
    const { startDate, endDate, cursor = 0 } = req.body;

    if (!org_uuid || !startDate || !endDate || !Number.isSafeInteger(cursor) || cursor < 0) {
      return res.status(400).json({ error: "Missing required fields." });
    }

    if (bankAccountNumber !== undefined && (typeof bankAccountNumber !== "string" || !/^\d{5,32}$/.test(bankAccountNumber))) {
      return res.status(400).json({ error: "Select a valid bank account." });
    }

    if (!["0", "1", "2"].includes(transactionType)) {
      return res.status(400).json({ error: "transactionType must be 0 (all), 1 (debit), or 2 (credit)." });
    }

    const ab_login_uuid = await resolveBankConnection(org_uuid, requestedUuid, undefined, req.query.entity_uuid);
    connectionId = ab_login_uuid;
    if (!ab_login_uuid) return res.status(404).json({ error: "Connect an Aruba Bank account first." });
    const { cookie, accountId: savedAccountId } = await getLoginDetails(org_uuid, ab_login_uuid, { requireAccount: !bankAccountNumber });
    let accountId = savedAccountId;
    let feedAccount = null;
    if (bankAccountNumber) {
      const overview = await getAccountOverview(cookie, AbortSignal.timeout(10000));
      const product = (overview?.portfolios?.[0]?.products || []).find(item =>
        String(item.accountNumber ?? "").replace(/[\s-]/g, "") === bankAccountNumber);
      if (!product?.accountId) {
        return res.status(409).json({ error: "The selected account is unavailable in the active portfolio." });
      }
      accountId = product.accountId;
      feedAccount = {
        id: bankAccountNumber, number: bankAccountNumber, lastFour: bankAccountNumber.slice(-4),
        name: product.accountName || product.displayName || product.name || "Bank account",
      };
    } else if (includeAccount === "true") {
      feedAccount = await loadBankFeedAccount({ cookie, accountId });
    }
    const result = await searchBankTransactions({
      cookie, accountId, bankAccountNumber, startDate, endDate, transactionType, cursor,
    });
    if (notifySync) {
      if (!Array.isArray(result?.items) || result.access === false) throw new FeedError("The bank did not return an accessible transaction feed.");
      await clearBankSessionAlert(supabase, org_uuid, "manual", connectionId);
    }
    res.json(feedAccount ? { ...result, feedAccount } : result);
  } catch (err) {
    if (notifySync && connectionId) {
      await sendBankSyncAlert(supabase, {
        orgUuid: req.query.org_uuid, purpose: "manual", connectionId,
        expired: isBankFeedSessionExpired(err), bankStatus: err?.response?.status, label: "Manual Aruba Bank Feed import",
      });
    }
    if (err.response && err.response.data && typeof err.response.data === "string") {
      return res.status(500).json({
        error: "Expected JSON, but received HTML",
        preview: err.response.data.slice(0, 300),
      });
    }

    console.error("❌ Error in /searchtransactions:", err.message);
    res.status(500).json({ error: err.message });
  }
});


router.post("/calculatebbo", async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid } = req.query;
    const { startDate, endDate } = req.body;

    if (!org_uuid || !ab_login_uuid || !startDate || !endDate) {
      return res.status(400).json({ error: "Missing required fields." });
    }

    // Get login info
    const { cookie, accountId } = await getLoginDetails(org_uuid, ab_login_uuid);
    const freshToken = await getVerificationToken(cookie);

    const headers = {
      "Content-Type": "application/json",
      Cookie: cookie,
      __requestverificationtoken: freshToken,
      Accept: "application/json, text/plain, */*",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      DNT: "1",
    };

    const payload = {
      accountNumber: accountId,
      startDate,
      endDate,
      counterpartyName: "",
      minAmount: { amount: null, currencyCode: "AWG" },
      maxAmount: { amount: null, currencyCode: "AWG" },
      transactionCode: "",
      transactionType: "2", // Credit only
      description: "",
      cursor: 0,
    };

    const result = await client.post(
      "https://onlinebank.arubabank.com/api/v2/transactionsearch/transactions",
      payload,
      { headers }
    );

    const transactions = result.data?.items || [];

    // Filter out reversed credit card entries
    const filtered = transactions.filter((tx) => {
      return !/REV \d{8}/.test(tx.description);
    });

    // Sum credits
    const totalRaw = filtered.reduce((sum, tx) => {
      const amt = tx.amountCurrency?.amount;
      return typeof amt === "number" ? sum + amt : sum;
    }, 0);

    const total = Math.round(totalRaw);
    const bbo_bavp = +(total * 0.04).toFixed(2);
    const bazv = +(total * 0.03).toFixed(2);
    const total_due = bbo_bavp + bazv;
    function formatDateMMDDYYYY(dateStr) {
      const d = new Date(dateStr);
      const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
      const dd = String(d.getUTCDate()).padStart(2, "0");
      const yyyy = d.getUTCFullYear();
      return `${mm}-${dd}-${yyyy}`;
    }
    const period = `${formatDateMMDDYYYY(startDate)} - ${formatDateMMDDYYYY(endDate)}`;
    res.json({
      total_raw: totalRaw.toFixed(2),
      total_rounded: total,
      bbo_bavp,
      bazv,
      total_due,
      period,
    });
  } catch (err) {
    if (err.response?.data && typeof err.response.data === "string") {
      return res.status(500).json({
        error: "Expected JSON, but received HTML",
        preview: err.response.data.slice(0, 300),
      });
    }

    console.error("❌ Error in /calculatebbo:", err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get("/beneficiaries", async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid: requestedUuid, entity_uuid, bank_account_number } = req.query;
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if ((bank_account_number !== undefined && (typeof bank_account_number !== "string" || !/^\d{5,32}$/.test(bank_account_number) || !entity_uuid))
      || (requestedUuid !== undefined && (typeof requestedUuid !== "string" || !uuid.test(requestedUuid)))
      || (entity_uuid !== undefined && (typeof entity_uuid !== "string" || !uuid.test(entity_uuid)))) {
      return res.status(400).json({ error: "Invalid bank connection or entity." });
    }
    const ab_login_uuid = await resolveBankConnection(org_uuid, requestedUuid, undefined, req.query.entity_uuid);
    if (!ab_login_uuid) return res.status(404).json({ error: "Connect Aruba Bank first." });
    let portfolioName;
    if (entity_uuid) {
      const { data, error } = await supabase.from("ab_login_details").select("entity_uuid")
        .eq("org_uuid", org_uuid).eq("ab_login_uuid", ab_login_uuid).maybeSingle();
      if (error) return res.status(503).json({ error: "Could not verify the linked entity." });
      if (data?.entity_uuid !== entity_uuid) {
        return res.status(403).json({ error: "Aruba Bank is linked to a different entity." });
      }
    }

    if (bank_account_number) {
      const { data, error } = await supabase.from("bank_feed_account_mappings").select("portfolio_name")
        .eq("org_uuid", org_uuid).eq("ab_login_uuid", ab_login_uuid)
        .eq("bank_account_number", bank_account_number).maybeSingle();
      if (error) return res.status(503).json({ error: "Could not verify the source account." });
      if (!data?.portfolio_name) return res.status(404).json({ error: "This source account is not linked to Aruba Bank." });
      portfolioName = data.portfolio_name;
    }
    const { cookie } = await getLoginDetails(org_uuid, ab_login_uuid, { requireAccount: false });
    const bankOrigin = "https://onlinebank.arubabank.com";
    const beneficiaryJar = new CookieJar();
    for (const pair of cookie.split(";")) {
      if (pair.trim()) await beneficiaryJar.setCookie(pair.trim() + "; Path=/; Secure", bankOrigin, { ignoreError: true });
    }
    const bank = wrapper(axios.create({ jar: beneficiaryJar, headers: client.defaults.headers }));
    const signal = AbortSignal.timeout(20000);
    const freshToken = await getVerificationToken(undefined, signal, bank);
    async function isSourcePortfolioActive() {
      const options = { signal, headers: { "Cache-Control": "no-cache" } };
      const [selection, overview] = await Promise.all([
        bank.get(bankOrigin + "/api/v2/general/portfolio", options),
        bank.get(bankOrigin + "/api/v2/JSSTBAccounts/getaccountoverview", options),
      ]);
      if (isBankFeedSessionExpired({ response: selection }) || isBankFeedSessionExpired({ response: overview })) {
        throw new BankFeedSessionExpired();
      }
      const active = selection.data?.portfolios?.find(item => item.isSelected === true);
      const products = overview.data?.portfolios?.[0]?.products || [];
      return active?.name === portfolioName && products.some(item =>
        String(item.accountNumber ?? "").replace(/[\s-]/g, "") === bank_account_number);
    }
    if (portfolioName && !await isSourcePortfolioActive()) {
      return res.status(409).json({ error: "Switch to the source account’s portfolio in AB Connect, then try again." });
    }
    const response = await bank.get(bankOrigin + "/api/v2/transfers/toaccounts/beneficiaries", {
      signal, headers: { __requestverificationtoken: freshToken, Accept: "application/json, text/plain, */*" },
    });
    if (isBankFeedSessionExpired({ response })) throw new BankFeedSessionExpired();
    if (portfolioName && !await isSourcePortfolioActive()) {
      return res.status(409).json({ error: "The active portfolio changed during lookup. Refresh AB Connect and try again." });
    }
    if (portfolioName) res.set("X-AB-Connect-Portfolio-Verified", "1");
    res.json(response.data);
  } catch (error) {
    if (isBankFeedSessionExpired(error)) return res.status(401).json({ error: "Sign in to Aruba Bank again." });
    console.error("Aruba Bank beneficiary lookup failed.", { status: error.response?.status });
    res.status(502).json({ error: "Could not load Aruba Bank beneficiaries." });
  }
});

router.get("/banksbycountry", async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid } = req.query;

    if (!org_uuid || !ab_login_uuid) {
      return res.status(400).json({ error: "Missing required fields." });
    }

    const { cookie } = await getLoginDetails(org_uuid, ab_login_uuid);
    const freshToken = await getVerificationToken(cookie);

    const headers = {
      "Content-Type": "application/json",
      Cookie: cookie,
      __requestverificationtoken: freshToken,
      Accept: "application/json, text/plain, */*",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      DNT: "1",
    };

    const result = await axios.get(
      "https://onlinebank.arubabank.com/api/v2/transfers/getBanksByCountry",
      { headers }
    );

    res.json(result.data);
  } catch (err) {
    console.error("❌ Error in /banksbycountry:", err.message);

    if (err.response?.data) {
      res.status(500).json({ error: "Failed to fetch banks", detail: err.response.data });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});

router.get("/billpayee", async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid, accountId } = req.query;

    if (!org_uuid || !ab_login_uuid || !accountId) {
      return res.status(400).json({ error: "Missing required fields." });
    }

    const { cookie } = await getLoginDetails(org_uuid, ab_login_uuid);
    const freshToken = await getVerificationToken(cookie);

    const headers = {
      "Content-Type": "application/json",
      Cookie: cookie,
      __requestverificationtoken: freshToken,
      Accept: "application/json, text/plain, */*",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      DNT: "1",
    };

    const result = await axios.get(
      `https://onlinebank.arubabank.com/api/v2/transfers/billpayee?accountId=${encodeURIComponent(accountId)}`,
      { headers }
    );

    res.json(result.data);
  } catch (err) {
    console.error("❌ Error in /billpayee:", err.message);

    if (err.response?.data) {
      res.status(500).json({ error: "Failed to fetch bill payee details", detail: err.response.data });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});


router.post("/transferbbo", async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid } = req.query;
    const { amount, persoonsnummer, periode, betalingskenmerk } = req.body;

    if (!org_uuid || !ab_login_uuid || !amount || !persoonsnummer || !periode || !betalingskenmerk) {
      return res.status(400).json({ error: "Missing required fields." });
    }

    const { cookie, accountId } = await getLoginDetails(org_uuid, ab_login_uuid);
    const freshToken = await getVerificationToken(cookie);

    const headers = {
      "Content-Type": "application/json",
      Cookie: cookie,
      __requestverificationtoken: freshToken,
      Accept: "application/json, text/plain, */*",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      Referer: "https://onlinebank.arubabank.com/transfers",
      Origin: "https://onlinebank.arubabank.com",
      DNT: "1"
    };

    const billPayeeFieldsValue = `${persoonsnummer}-${periode}-${betalingskenmerk}`;

    const extensionData = JSON.stringify([
      {
        id: "28279",
        attributeId: "ea2b829c-3477-4433-8741-7e64dfde7939",
        billPayeeId: "2df04f6e-b346-42fe-92fd-4ebf1871aa1a",
        name: "28279_1",
        displayName: "Persoonsnummer",
        sample: "50001234",
        instructions: "^[0-9]{1,8}$",
        type: "-",
        value: persoonsnummer,
      },
      {
        id: "28279",
        attributeId: "ac45572e-6bc8-4c14-ad2d-d87acc6e756f",
        billPayeeId: "2df04f6e-b346-42fe-92fd-4ebf1871aa1a",
        name: "28279_2",
        displayName: "Periode",
        sample: "YY/MM (17/01)",
        instructions: "^\\d{2}\/(0[1-9]|1[0-2])$",
        type: "-",
        value: periode,
      },
      {
        id: "28279",
        attributeId: "dbe3888c-4728-410d-9850-3371769b7fdd",
        billPayeeId: "2df04f6e-b346-42fe-92fd-4ebf1871aa1a",
        name: "28279_3",
        displayName: "Betalingskenmerk",
        sample: "max 15 digits",
        instructions: "^[0-9]{1,15}$",
        type: null,
        value: betalingskenmerk,
      }
    ]);

    const payload = {
      beneficiaryAccountNumber: "1514017",
      beneficiaryName: "DIMP BBO",
      paymentReference: null,
      bicCode: "ARUBAWAX",
      beneficiaryBankCountry: "AW",
      transferRequestType: 3,
      billPayeeFieldsValue,
      addressType: "BillPayee",
      extensionData,
      description: billPayeeFieldsValue,
      amount,
      currency: "AWG",
      accountFrom: "6028380190",
      paymentDate: new Date().toISOString(),
      orderRef: null,
      editId: null,
      pageType: "Payments",
      tZ: 240,
      isRecurringPayment: false,
      recurringPaymentPeriod: null,
      term: "1",
      recurringTimes: null,
      endDate: null,
      saveBeneficiaryAddress: false
    };

    const response = await axios.post(
      "https://onlinebank.arubabank.com/api/v2/transfers/submit",
      payload,
      { headers }
    );

    if (response.data?.callIsSuccess) {
      res.json({ message: "✅ Transfer submitted successfully.", result: response.data });
    } else {
      res.status(500).json({ error: "Transfer failed.", detail: response.data });
    }
  } catch (err) {
    console.error("❌ Error in /transferbbo:", err.message);
    if (err.response?.data) {
      res.status(500).json({ error: "Transfer failed.", detail: err.response.data });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});


router.post("/extractbboinfo", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded." });
    }

    const data = await pdfParse(req.file.buffer);
    const text = data.text;

    console.log("📝 PDF Text Preview:\n", text.slice(0, 1000));

    const persoonsnummerMatch = text.match(/Persoonsnummer[:\s]+(\d{6,10})/i);

    const bboMatch = text.match(/Verschuldigde\s+BBO\/?BAVP\s+Betalingskenmerk\s+(\d+):\s*([\d,.]+)/i) ||
                     text.match(/Verschuldigde\s+BBO\/?BAVPBetalingskenmerk\s*(\d+):\s*([\d,.]+)/i);

    const bazvMatch = text.match(/Verschuldigde\s+BAZV\s+Betalingskenmerk\s+(\d+):\s*([\d,.]+)/i) ||
                      text.match(/Verschuldigde\s+BAZVBetalingskenmerk\s*(\d+):\s*([\d,.]+)/i);

    // 🧠 Match periode using both new and old formats
    const periodeMatch =
      text.match(/van\s+(\d{2})\s+\w+\.\s+(\d{4})\s+tot\s+(\d{2})\s+\w+\.\s+(\d{4})/i) || // old format
      text.match(/BBO.*?:\s*(\d{2})\s+(\w+)\.\s+(\d{4})\s*-\s*(\d{2})\s+(\w+)\.\s+(\d{4})/i); // new format

    if (!persoonsnummerMatch || !bboMatch || !bazvMatch || !periodeMatch) {
      return res.status(422).json({
        error: "Required fields not found in PDF.",
        preview: text.slice(0, 1000)
      });
    }

    const persoonsnummer = persoonsnummerMatch[1];
    const bbo_bavp_kenmerk = bboMatch[1];
    const bbo_bavp = parseFloat(bboMatch[2].replace(",", "."));
    const bazv_kenmerk = bazvMatch[1];
    const bazv = parseFloat(bazvMatch[2].replace(",", "."));

    let periode;

    // Normalize period for both formats
    if (periodeMatch.length === 5) {
      const year = periodeMatch[2]?.slice(2); // old
      const month = periodeMatch[1].padStart(2, "0");
      periode = `${year}/${month}`;
    } else if (periodeMatch.length === 7) {
      const year = periodeMatch[3]?.slice(2); // new
      const monthStr = periodeMatch[2]?.toLowerCase();
      const monthMap = {
        jan: "01", feb: "02", mrt: "03", apr: "04",
        mei: "05", jun: "06", jul: "07", aug: "08",
        sep: "09", okt: "10", nov: "11", dec: "12"
      };
      const month = monthMap[monthStr] || "??";
      periode = `${year}/${month}`;
    }

    res.json({
      persoonsnummer,
      periode,
      bbo_bavp_kenmerk,
      bbo_bavp,
      bazv_kenmerk,
      bazv
    });
  } catch (err) {
    console.error("❌ Error extracting PDF:", err.message);
    res.status(500).json({ error: "Failed to extract BBO info." });
  }
});

/////

router.post("/uploadpaybbo", upload.single("file"), async (req, res) => {
  try {
    const { org_uuid, ab_login_uuid } = req.query;

    if (!org_uuid || !ab_login_uuid || !req.file) {
      return res.status(400).json({ error: "Missing required fields or file." });
    }

    const data = await pdfParse(req.file.buffer);
    const text = data.text;
    console.log("📄 UploadPayBBO Text Preview:\n", text.slice(0, 1000));

    const persoonsnummerMatch = text.match(/Persoonsnummer[:\s]+(\d{6,10})/i);
    const bboMatch = text.match(/Verschuldigde\s+BBO\/?BAVP\s+Betalingskenmerk\s+(\d+):\s*([\d,.]+)/i) ||
                     text.match(/Verschuldigde\s+BBO\/?BAVPBetalingskenmerk\s*(\d+):\s*([\d,.]+)/i);

    const periodeMatch =
      text.match(/van\s+(\d{2})\s+\w+\.\s+(\d{4})\s+tot\s+(\d{2})\s+\w+\.\s+(\d{4})/i) ||
      text.match(/BBO.*?:\s*(\d{2})\s+(\w+)\.\s+(\d{4})\s*-\s*(\d{2})\s+(\w+)\.\s+(\d{4})/i);

    if (!persoonsnummerMatch || !bboMatch || !periodeMatch) {
      return res.status(422).json({ error: "Required fields not found in PDF.", preview: text.slice(0, 1000) });
    }

    const persoonsnummer = persoonsnummerMatch[1];
    const betalingskenmerk = bboMatch[1];
    const amount = parseFloat(bboMatch[2].replace(",", "."));

    let periode;
    if (periodeMatch.length === 5) {
      const year = periodeMatch[2]?.slice(2);
      const month = periodeMatch[1].padStart(2, "0");
      periode = `${year}/${month}`;
    } else if (periodeMatch.length === 7) {
      const year = periodeMatch[3]?.slice(2);
      const monthMap = {
        jan: "01", feb: "02", mrt: "03", apr: "04",
        mei: "05", jun: "06", jul: "07", aug: "08",
        sep: "09", okt: "10", nov: "11", dec: "12"
      };
      const monthStr = periodeMatch[2]?.toLowerCase();
      const month = monthMap[monthStr] || "??";
      periode = `${year}/${month}`;
    }

    // 🔁 Reuse existing transferbbo logic inline
    const { cookie, accountId } = await getLoginDetails(org_uuid, ab_login_uuid);
    const freshToken = await getVerificationToken(cookie);

    const headers = {
      "Content-Type": "application/json",
      Cookie: cookie,
      __requestverificationtoken: freshToken,
      Accept: "application/json, text/plain, */*",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      Referer: "https://onlinebank.arubabank.com/transfers",
      Origin: "https://onlinebank.arubabank.com",
      DNT: "1"
    };

    const billPayeeFieldsValue = `${persoonsnummer}-${periode}-${betalingskenmerk}`;

    const extensionData = JSON.stringify([
      {
        id: "28279",
        attributeId: "ea2b829c-3477-4433-8741-7e64dfde7939",
        billPayeeId: "2df04f6e-b346-42fe-92fd-4ebf1871aa1a",
        name: "28279_1",
        displayName: "Persoonsnummer",
        sample: "50001234",
        instructions: "^[0-9]{1,8}$",
        type: "-",
        value: persoonsnummer,
      },
      {
        id: "28279",
        attributeId: "ac45572e-6bc8-4c14-ad2d-d87acc6e756f",
        billPayeeId: "2df04f6e-b346-42fe-92fd-4ebf1871aa1a",
        name: "28279_2",
        displayName: "Periode",
        sample: "YY/MM (17/01)",
        instructions: "^\\d{2}\\/(0[1-9]|1[0-2])$",
        type: "-",
        value: periode,
      },
      {
        id: "28279",
        attributeId: "dbe3888c-4728-410d-9850-3371769b7fdd",
        billPayeeId: "2df04f6e-b346-42fe-92fd-4ebf1871aa1a",
        name: "28279_3",
        displayName: "Betalingskenmerk",
        sample: "max 15 digits",
        instructions: "^[0-9]{1,15}$",
        type: null,
        value: betalingskenmerk,
      }
    ]);

    const payload = {
      beneficiaryAccountNumber: "1514017",
      beneficiaryName: "DIMP BBO",
      paymentReference: null,
      bicCode: "ARUBAWAX",
      beneficiaryBankCountry: "AW",
      transferRequestType: 3,
      billPayeeFieldsValue,
      addressType: "BillPayee",
      extensionData,
      description: billPayeeFieldsValue,
      amount,
      currency: "AWG",
      accountFrom: "6028380190",
      paymentDate: new Date().toISOString(),
      orderRef: null,
      editId: null,
      pageType: "Payments",
      tZ: 240,
      isRecurringPayment: false,
      recurringPaymentPeriod: null,
      term: "1",
      recurringTimes: null,
      endDate: null,
      saveBeneficiaryAddress: false
    };

    const response = await axios.post(
      "https://onlinebank.arubabank.com/api/v2/transfers/submit",
      payload,
      { headers }
    );

    if (response.data?.callIsSuccess) {
      res.json({ message: "✅ UploadPayBBO transfer complete.", result: response.data });
    } else {
      res.status(500).json({ error: "Transfer failed.", detail: response.data });
    }
  } catch (err) {
    console.error("❌ Error in /uploadpaybbo:", err.message);
    res.status(500).json({ error: "Internal server error.", detail: err.message });
  }
});


export default router;
import { extractVerificationToken, readVerificationFields } from "./verificationToken.js";
