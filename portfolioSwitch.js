import { getLoginDetails, saveLoginDetailsToSupabase } from "./supabaseUtil.js";
import { getVerificationToken } from "./arubabankAPI.js";
import { getAccountOverview } from "./endpoints.js";
import { switchPortfolioRaw } from "./endpoints.js";
import axios from "axios";

/**
 * Switch portfolio and return updated account overview
 */
export async function switchAndVerifyPortfolio(portfolioId, org_uuid, ab_login_uuid) {
  try {
    const cookie = await getLoginDetails(org_uuid, ab_login_uuid);
    const token = await getVerificationToken();

    // Switch the portfolio (returns { updated: true })
    const switchResult = await switchPortfolioRaw(portfolioId, cookie, token);

    if (!switchResult?.updated) {
      throw new Error("Bank did not confirm switch success.");
    }

    // ⚠️ Optional delay (helps update server session)
    await new Promise((r) => setTimeout(r, 1000));

    // Ping dashboard route to refresh context
    await axios.get("https://onlinebank.arubabank.com/api/v2/general/checkrouteaccess?route=/dashboard", {
      headers: { Cookie: cookie },
    });

    // Fetch updated account overview
    const updatedOverview = await getAccountOverview(cookie);

    // ✅ Save new session state (optional but smart)
    await saveLoginDetailsToSupabase(cookie, token, org_uuid, ab_login_uuid);

    return {
      success: true,
      switchResult,
      updatedOverview,
    };
  } catch (err) {
    console.error("❌ Error during switch:", err.message);
    return {
      error: err.message,
      response: err.response?.data || null,
    };
  }
}