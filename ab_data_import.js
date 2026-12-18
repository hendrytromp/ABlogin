import cron from "node-cron";
import db from "./db.js"; // your Supabase or db client
import { getLoginDetails, getAccountOverview } from "./endpoints.js";
import { postJournalEntryToQBO } from "./qbo.js";
import dayjs from "dayjs";

// Load all cron jobs based on db cron_schedule
async function setupDynamicCrons() {
  const { data: logins, error } = await db
    .from("ab_login_details")
    .select("*")
    .eq("cron_active", true)
    .not("cron_schedule", "is", null);

  if (error) return console.error("❌ DB Error loading cron configs:", error);

  for (const login of logins) {
    const { org_uuid, ab_login_uuid, qbo_integration_uuid, cron_schedule, date_cycle = 7 } = login;

    cron.schedule(cron_schedule, async () => {
      console.log(`\n🔁 Running cron for ${ab_login_uuid} at ${cron_schedule}`);
      try {
        const cookie = await getLoginDetails(org_uuid, ab_login_uuid);
        const accounts = await getAccountOverview(cookie);

        const endDate = dayjs().format("YYYY-MM-DD");
        const startDate = dayjs().subtract(date_cycle, "day").format("YYYY-MM-DD");

        for (const acc of accounts) {
          let page = 1;
          let keepGoing = true;

          while (keepGoing) {
            const res = await fetch(
              `http://localhost:3000/api/v1/transactions?org_uuid=${org_uuid}&ab_login_uuid=${ab_login_uuid}&account_id=${encodeURIComponent(
                acc.accountId
              )}&pageNumber=${page}`
            );
            const txns = await res.json();

            if (!Array.isArray(txns) || txns.length === 0) {
              keepGoing = false;
              break;
            }

            for (const txn of txns) {
              await postJournalEntryToQBO(txn, org_uuid, qbo_integration_uuid);
            }

            console.log(`✅ Synced page ${page} for ${acc.accountId}`);
            page++;
          }
        }
      } catch (err) {
        console.error(`❌ Cron job failed for ${ab_login_uuid}:`, err.message);
      }
    });
  }
}

// Start all jobs
setupDynamicCrons();
