import { bankSessionTable } from "./bankSessionTable.js";
// arubabankAPI.js
import axios from "axios";
import { wrapper } from "axios-cookiejar-support";
import { CookieJar } from "tough-cookie";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { encrypt } from "./cryptoHelpers.js";
// import { getLoginDetails } from "./endpoints.js"; // or the correct file
// Load environment variables from the .env file
dotenv.config();

class ArubaBankAPI {
  constructor() {
    this.serverUrl = "https://onlinebank.arubabank.com/";
    this.headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/81.0.4044.122 Safari/537.36",
    };

    // Get Supabase credentials from environment variables.
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_KEY;

    if (!supabaseUrl || !supabaseKey) {
      console.error(
        "Error: SUPABASE_URL or SUPABASE_KEY environment variable is missing."
      );
      process.exit(1);
    }
    this.supabase = createClient(supabaseUrl, supabaseKey);

    // Create a cookie jar and an axios instance with cookie jar support.
    this.cookieJar = new CookieJar();
    this.client = wrapper(
      axios.create({
        jar: this.cookieJar,
        withCredentials: true,
        headers: this.headers,
      })
    );
  }

  getUrl(page = null) {
    return page ? `${this.serverUrl}${page}` : this.serverUrl;
  }

  async cookieJarToString() {
    // Get cookies for the server URL
    const cookies = await this.cookieJar.getCookies(this.serverUrl);
    const cookieObj = {};
    cookies.forEach((cookie) => {
      cookieObj[cookie.key] = cookie.value;
    });
    const cookieParts = [];
    // Add critical cookies in the correct order.
    if (cookieObj["BRSESSION"]) {
      cookieParts.push(`BRSESSION=${cookieObj["BRSESSION"]}`);
      delete cookieObj["BRSESSION"];
    }
    if (cookieObj[".BRAUTH"]) {
      cookieParts.push(`.BRAUTH=${cookieObj[".BRAUTH"]}`);
      delete cookieObj[".BRAUTH"];
    }
    if (cookieObj["TrxStsTrack"]) {
      cookieParts.push(`TrxStsTrack=${cookieObj["TrxStsTrack"]}`);
      delete cookieObj["TrxStsTrack"];
    }
    // Append the remaining cookies.
    for (const key in cookieObj) {
      cookieParts.push(`${key}=${cookieObj[key]}`);
    }
    return cookieParts.join("; ");
  }


  async login(username, password, org_uuid, ab_login_uuid, purpose, entity_uuid, existingConnection) {
    try {
      // STEP 1: Get the page and token
      const response = await this.client.get(this.getUrl());
      const { appStateHtml, hasVerificationInput } = readVerificationFields(response.data);

      const hiddenToken = extractVerificationToken(appStateHtml);
      if (!hiddenToken) {
        console.warn("Unexpected bank login page", {
          status: response.status,
          contentType: response.headers?.["content-type"],
          hasAppState: appStateHtml !== null,
          appStateLength: appStateHtml?.trim().length ?? 0,
          usesLegacyQuoteEncoding: appStateHtml?.includes("&q;") ?? false,
          mentionsVerificationToken: /requestverificationtoken|antiforgery|csrf/i.test(appStateHtml ?? ""),
          hasJsonValueField: /"value"\s*:/.test(appStateHtml ?? ""),
          hasVerificationInput,
          redirected: Boolean(response.request?.res?.responseUrl &&
            response.request.res.responseUrl !== response.config?.url),
        });
        const error = new Error("Bank login page did not provide the expected verification token.");
        error.code = "BANK_LOGIN_TOKEN_MISSING";
        throw error;
      }


      const cookies = await this.cookieJar.getCookies(this.serverUrl);
      const cookieToken = cookies.find(c => c.key === "__RequestVerificationToken")?.value || "";

      this.headers["__RequestVerificationToken"] = hiddenToken;
      this.headers["X-Verification-Token-Cookie"] = cookieToken;

      // STEP 2: Perform login
      const params = new URLSearchParams();
      params.append("username", username);
      params.append("tokentype", "softToken");
      params.append("password", password);

      const loginUrl = this.getUrl("api/v2/account/login");
      await this.client.post(loginUrl, params, {
        headers: {
          ...this.headers,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      });

      const { data: overview } = await this.client.get(
        this.getUrl("api/v2/JSSTBAccounts/getaccountoverview")
      );
      const accountId = overview?.portfolios?.[0]?.products?.[0]?.accountId;
      if (!accountId) throw new Error("No account was available after bank login.");

      const sessionCookies = await this.cookieJarToString();
      await this.saveLoginDetailsToSupabase(sessionCookies, hiddenToken, org_uuid, ab_login_uuid, accountId, username, purpose, entity_uuid, existingConnection);
      return true;
    } catch (error) {
      throw error;
    }
  }

/**
 * Inserts or updates the login details for a specific organization.
 * Encrypts the username, session token, and cookie before saving.
 * Updates the saved connection only if its credentials have not changed during sign-in.
 */
async saveLoginDetailsToSupabase(cookies, token, org_uuid, ab_login_uuid, accountId, username, purpose, entity_uuid, existingConnection) {
    if (!cookies || !token) throw new Error("Bank session credentials are missing.");

    const details = {
      cookie: encrypt(cookies),
      token: encrypt(token),
      username_encrypted: encrypt(username),
      cron_active: true,
      last_connection_synced_at: new Date().toISOString(),
      org_uuid,
      ab_login_uuid,
      entity_uuid,
      accountId,
    };
    const table = this.supabase.from(bankSessionTable(purpose));
    if (!existingConnection) {
      const { error } = await table.insert(details);
      if (error?.code === "23505") {
        throw Object.assign(new Error("Bank login already exists."), { code: "BANK_LOGIN_CHANGED" });
      }
      if (error) throw new Error("Could not save the bank session.");
      return;
    }

    let update = table.update(details).match({ org_uuid, entity_uuid, ab_login_uuid });
    for (const field of ["username_encrypted", "cookie"]) {
      const previous = existingConnection[field];
      update = previous == null ? update.is(field, null) : update.eq(field, previous);
    }
    const { data, error } = await update.select("ab_login_uuid").maybeSingle();
    if (!error && !data) {
      throw Object.assign(new Error("Bank login changed."), { code: "BANK_LOGIN_CHANGED" });
    }

    if (error) throw new Error("Could not save the bank session.");
  }
}

export default ArubaBankAPI;
import { extractVerificationToken, readVerificationFields } from "./verificationToken.js";
