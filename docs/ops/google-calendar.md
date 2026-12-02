# Connect Google Calendar (bring your own OAuth client)

Dayline reads Google Calendar through an OAuth client in your own Google Cloud project, read-only (`calendar.readonly`). Dayline never writes to the calendar. Spec §11; built in M3c.

## Once, in Google Cloud

1. In the Google Cloud console, create a project (or pick one), then enable the **Google Calendar API** (APIs & Services → Library).
2. **OAuth consent screen** (Google Auth Platform → Branding / Audience): user type **External**, app name "Dayline", your email as support and developer contact. Add the scope `.../auth/calendar.readonly` under Data access.
3. **Publishing status: In production.** In **Testing**, Google expires every refresh token after 7 days, so Dayline would ask you to reconnect every week. In production, an app that is not verified still works for you; Google shows an "unverified app" warning on the consent screen, which you can pass through (Advanced → continue).
   - **Staging, 2026-11-28: In production.** The Branding page needed an app home page and a privacy policy link before Google would publish; the privacy policy is Dayline's own `/privacy.html` (`apps/web/public/privacy.html`). The founder reconnected after publishing, so the access doesn't expire after 7 days. Google shows "Google hasn't verified this app" (Advanced → Go to … (unsafe)) on each connect, and there is a 100-user cap. A test user had been added first; before that, Google showed "Access blocked: … has not completed the Google verification process" (Error 403: access_denied), even for the developer.
4. **Credentials → Create credentials → OAuth client ID**, type **Web application**. Under **Authorized redirect URIs** add exactly the address Dayline shows in Settings → Calendar. For staging that is:

   `https://dayline.example.com/api/oauth/google/callback`

   (It is `DAYLINE_PUBLIC_URL` plus `/api/oauth/google/callback`. Google accepts an https redirect on a private address; the browser, not Google, follows it.)
5. Copy the client ID and secret.

## In Dayline

1. Settings → **Calendar**: paste the client ID and secret, and save. The secret is stored encrypted and never shown again; you can replace it.
2. **Connect Google Calendar**: Google's consent page opens; sign in and allow read access. You come back to Settings.
3. Choose which calendars to read (the primary one is on by default). Today shows the agenda; your agent can read it through `calendar_today`, `calendar_list_events` and `calendar_get_event`.

## When it stops working

If Google stops accepting the access (you removed it in your Google account, the 7-day Testing limit, a changed secret), Dayline shows one Inbox card, **Reconnect Google Calendar**, and Today says the agenda could not be read instead of showing an empty day. Connect again from Settings; the card resolves itself.

Sources: Google's OAuth 2.0 overview, refresh token expiration (https://developers.google.com/identity/protocols/oauth2); app audience and test users (https://support.google.com/cloud/answer/15549945).
