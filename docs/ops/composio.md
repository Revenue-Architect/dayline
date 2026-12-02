# Connect apps through Composio

Dayline reaches Gmail, Slack, Notion, GitHub and the rest of Composio's catalogue through your own Composio account (ADR-063). Your agent can read them at once; anything that sends, posts, creates or deletes arrives as an Inbox card, and Dayline runs it only after you approve.

1. Create a Composio account and copy an API key from its dashboard (https://platform.composio.dev).
2. In Dayline, Settings → **Integrations**: paste the key and save. Dayline checks it with Composio first.
3. Find an app and press **Connect**. Composio's page signs you in to that app and sends you back to Settings.

There is no OAuth app to register: Composio's managed auth is used. Calls go through Composio's cloud, under its terms and pricing. To stop, disconnect an app, or remove the key.
