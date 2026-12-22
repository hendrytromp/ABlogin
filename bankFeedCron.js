import { clearBankSessionAlert, sendBankSyncAlert } from "./bankSyncAlerts.js";
import { bankSessionTable } from "./bankSessionTable.js";
import { createHash } from "node:crypto";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = (value, length) => typeof value === "string" ? value.trim().slice(0, length) : "";

function bankDate(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  const iso = match ? [match[3], match[1], match[2]].join("-") : value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const date = new Date(iso + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

function bankRows(items, accountKey, start, end) {
  return items.flatMap(item => {
    const date = bankDate(item?.transactionDate);
    const rawAmount = item?.amountCurrency?.amount;
    const amount = typeof rawAmount === "number" || typeof rawAmount === "string" ? Math.abs(Number(rawAmount)) : 0;
    const currency = item?.amountCurrency?.currencyCode;
    const reference = text(item?.bankMateReferenceNumber, 200);
    const providerId = text(item?.transactionDetailRefId, 512);
    if (!date || date < start || date > end || typeof item?.isDebit !== "boolean"
      || !Number.isFinite(amount) || amount <= 0 || typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)
      || (!providerId && !reference)) return [];
    const rawBalance = item.balanceCurrency?.amount;
    const balance = typeof rawBalance === "number" || (typeof rawBalance === "string" && rawBalance.trim())
      ? Number(rawBalance) : NaN;
    const balanceCurrency = item.balanceCurrency?.currencyCode;
    const validBalance = Number.isFinite(balance) && Math.abs(balance) < 1e16
      && typeof balanceCurrency === "string" && /^[A-Z]{3}$/.test(balanceCurrency);
    const direction = item.isDebit ? "DEBIT" : "CREDIT";
    const source = providerId || JSON.stringify([reference, date, direction, amount, currency]);
    return [{ source_key: hash([accountKey, source]), direction, transaction_date: date,
      reference_number: reference || null, description: text(item.description, 2000), amount, currency,
      transaction_code: typeof item.transactionCode === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(item.transactionCode) ? item.transactionCode : null,
      balance_amount: validBalance ? balance : null, balance_currency: validBalance ? balanceCurrency : null }];
  });
}

export class FeedError extends Error {}

export class BankFeedSessionExpired extends Error {
  constructor() {
    super("Sign in with the automatic Aruba Bank login to resume scheduled imports.");
  }
}

export function isBankFeedSessionExpired(error) {
  if (error instanceof BankFeedSessionExpired || error?.response?.status === 401) return true;
  const response = error?.response?.data;
  const detail = [response?.error, response?.errorDescription, response?.message]
    .filter(value => typeof value === "string").join(" ");
  if (/\b(?:invalid|expired|missing)\b.{0,40}\b(?:session|token)\b|\b(?:session|token)\b.{0,40}\b(?:invalid|expired|missing)\b/i.test(detail)) {
    return true;
  }
  const responseUrl = error?.response?.request?.res?.responseUrl;
  if (!responseUrl) return false;
  const path = URL.canParse(responseUrl) ? new URL(responseUrl).pathname : "";
  return /(?:^|\/)(?:login|logon|signin)(?:\/|$)/i.test(path);
}

function moveDate(value, days) {
  const date = new Date(value + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function createBankFeedWorker({ supabase, loadTargets, search }) {
  let running = false;

  async function run(job) {
    let errorMessage = null;
    let connectionId = null;
    try {
      const { data, error } = await supabase.from(bankSessionTable("automatic"))
        .select("ab_login_uuid").eq("org_uuid", job.org_uuid).maybeSingle();
      if (error) throw error;
      connectionId = data?.ab_login_uuid ?? null;

      for await (const { connection, account } of loadTargets(job.org_uuid, job.source_account_number)) {
        const accountKey = hash([job.org_uuid, "ARUBA_BANK", account.id]);
        let start = job.start_date;
        while (start <= job.end_date) {
          const possibleEnd = moveDate(start, 30);
          const end = possibleEnd < job.end_date ? possibleEnd : job.end_date;
          let cursor = 0;
          for (let page = 0; ; page += 1) {
            if (page >= 250) throw new FeedError("Bank pagination exceeded the scheduled import limit.");
            const data = await search({
              ...connection, transactionType: "0", cursor,
              startDate: start + "T00:00:00.000Z",
              endDate: end + "T23:59:59.000Z",
            });
            if (!Array.isArray(data?.items) || data.access === false) {
              throw new FeedError("Aruba Bank did not return an accessible transaction feed.");
            }
            const rows = bankRows(data.items, accountKey, start, end);
            if (account.currency && rows.some(row => row.currency !== account.currency)) {
              throw new FeedError("The mapped bank account returned a different currency.");
            }
            const { error } = await supabase.rpc("save_aruba_bank_feed_run_page", {
              p_run: job.run_uuid, p_account_key: accountKey, p_account_name: text(account.name, 160) || "Bank account",
              p_account_last_four: account.lastFour, p_account_number: account.number, p_rows: rows, p_skipped: data.items.length - rows.length,
            });
            if (error) throw new FeedError("Could not save this page. The schedule may have changed.");
            const next = data.nextCursor ?? data.cursor;
            const more = data.hasMoreResults ?? data.hasMore ?? data.hasNextPage;
            if (more === false || next == null) break;
            if (!Number.isSafeInteger(next) || next <= cursor) {
              if (more === true) throw new FeedError("Aruba Bank returned an invalid continuation cursor.");
              break;
            }
            cursor = next;
          }
          start = moveDate(end, 1);
        }
      }
      if (connectionId) await clearBankSessionAlert(supabase, job.org_uuid, "automatic", connectionId);
    } catch (error) {
      const sessionExpired = isBankFeedSessionExpired(error);
      const bankStatus = error?.response?.status;
      if (sessionExpired) {
        errorMessage = new BankFeedSessionExpired().message;
      } else {
        if (!(error instanceof FeedError)) {
          console.error("Scheduled Aruba Bank request failed.", {
            status: Number.isInteger(bankStatus) ? bankStatus : undefined,
            timeout: error?.code === "ERR_CANCELED" || error?.code === "ECONNABORTED",
          });
        }
        errorMessage = error instanceof FeedError ? error.message
          : Number.isInteger(bankStatus) ? "Aruba Bank rejected the transaction request (HTTP " + bankStatus + ")."
          : "Could not complete the bank import. Check the Aruba Bank connection.";
      }
      await sendBankSyncAlert(supabase, {
        orgUuid: job.org_uuid, purpose: "automatic", connectionId,
        expired: sessionExpired, bankStatus, runId: job.run_uuid, label: "Scheduled Aruba Bank Feed import",
      });
    }
    const { error } = await supabase.rpc("finish_aruba_bank_feed_run", { p_run: job.run_uuid, p_error: errorMessage });
    if (error) console.error("Could not record the scheduled bank feed result.", error.code);
  }

  return async function tick() {
    if (running) return;
    running = true;
    try {
      for (let jobs = 0; jobs < 5; jobs += 1) {
        const { data, error } = await supabase.rpc("claim_aruba_bank_feed_run");
        if (error) {
          console.error("Could not claim a scheduled bank feed import.", error.code);
          return;
        }
        if (!data) return;
        await run(data);
      }
    } catch {
      console.error("Scheduled bank feed worker stopped unexpectedly.");
    } finally {
      running = false;
    }
  };
}
