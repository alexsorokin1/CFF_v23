# CFF — Cheap Fucks Factory

A two-person spending and savings tracker. Each person chooses a name and password, enters their monthly salary after taxes, logs personal spending, and sees an estimated amount available to save. Rent, water, electricity, internet, and gas are entered by month and split 50/50.

## Run on Unraid

1. Put this `cff` folder in an Unraid appdata location, such as `/mnt/user/appdata/cff`.
2. From that folder, run `docker compose up -d --build` (using the Unraid terminal or a Compose manager).
3. Open `http://YOUR-UNRAID-IP:38427` from a device on your home network.

Open the app through this address. Opening `public/index.html` directly only shows a design preview; sign-in and saving require the Node server.

The Compose file uses host port 38427 by default and saves all data and receipt photos in `./data`. To use another host port, set `CFF_PORT` in a `.env` file beside `compose.yaml` (for example, `CFF_PORT=41258`) before running Compose. The app still listens on port 3000 inside the container. You can change `CURRENCY` to a three-letter currency code such as `USD` or `EUR`; it only changes display formatting, not stored amounts.

## How it works

- Sign in to your account. CFF asks about your take home salary once per account in the current month if you have yet to enter it. The dashboard carries your last saved salary forward until you set a new amount. Use **Edit salary** to change the amount for the month you’re viewing.
- Choose **Personal** or **Household** when adding spending. Both accounts can see household purchases and their attached receipts. The person who added a purchase can delete it. Salaries and personal purchases are private.
- Scan a receipt to draft the merchant, purchase total, and item names. Review the editable **Items bought** list and fill in any missing details. Click the receipt icon on a saved transaction to view the photo in a popup. Close it with **×** or **Esc**.
- Enter each shared bill's actual amount for each month. Missing amounts count as zero until entered.
- **Monthly settlement** on the overview shows one net transfer for the selected month. It includes household purchases and bills with a recorded payer. On older household purchases, the payer starts as the person who entered the expense. Use **Change payer** on your purchase to correct it. The sender chooses **Mark as sent** after transferring outside CFF. The recipient chooses **Confirm receipt**. CFF deducts the payment once both accounts confirm. Choose **Refresh summary** to see new updates.
- In **New spending**, select **Shared bill**, choose the bill type and who paid, and optionally attach a receipt. Each bill type has one amount per month. In **Shared bills**, **Apply to all bills** records the chosen payer for every entered bill in the selected month.
- Choose **Groceries** or **Other (describe it)** from the **Shared bill** dropdown for variable purchases. Each entry is saved as a separate household purchase. Use **Paid by** to pick either account.
- Schedule a **Bill review meeting** from the overview. Both accounts can see, update, or cancel the meeting for the selected month. This schedules it inside CFF.
- **Available to save** subtracts personal spending, half of household purchases, and half of shared bills from monthly salary.
- Switch months with the month selector. Data for other months stays available.
- Use the sun/moon button on the welcome screen or dashboard to switch between light and dark mode. Your choice is saved in that browser.

## Data and access

All data is stored in `data/cff.json` and photos in `data/receipts`. Back up the `data` directory. Passwords are stored as salted scrypt hashes, and sign-in sessions are held in memory for up to 30 days; restarting the container signs everyone out. Use HTTPS through a reverse proxy if accessing CFF outside your trusted home network.

## Local development

Node 20 or newer is sufficient for the main app: `node server.js`. Receipt scanning also requires the `tesseract` executable to be installed locally. In Docker, it is included automatically.

## Try Gemini on Unraid

Copy the extracted files into `/mnt/user/appdata/cff` on Unraid. Put `Dockerfile` directly in that folder and keep `data`. Create a key in [Google AI Studio](https://aistudio.google.com/apikey). Run the following in the Unraid terminal and paste the key when prompted. The terminal hides the key as you type.

```sh
cd /mnt/user/appdata/cff
umask 077
read -rsp 'Gemini API key: ' cff_gemini_key
printf '\n'
if [ -n "$cff_gemini_key" ]; then
  printf 'GEMINI_API_KEY=%s\n' "$cff_gemini_key" > .gemini.env
  chmod 600 .gemini.env
fi
unset cff_gemini_key
test -s .gemini.env && docker build -t cff:gmail-bills-v23 .
```

After the build succeeds, replace the running container and check the version.

```sh
docker rm -f cff && docker run --pull=never -d --name cff --restart unless-stopped --env-file /mnt/user/appdata/cff/.gemini.env -p 38427:3000 -e CURRENCY=ILS -v /mnt/user/appdata/cff/data:/data cff:gmail-bills-v23
curl -s http://127.0.0.1:38427/api/version
```

The version check should return `{"version":"gmail-bills-v23","scanner":"gemini"}`. This confirms the key was loaded. Open **Add spending**, pick **Gemini** under **Receipt scanner**, and upload the original photo. Review the editable items and amount before saving. Use **Local OCR** for an on-server comparison. Gemini sends the selected receipt photo to Google. The optional `GEMINI_MODEL` setting in `.gemini.env` defaults to `gemini-3.8-flash`.

If you use Docker Compose, run `docker compose --env-file .gemini.env up -d --build` from the app folder with the same key file.

On a temporary Gemini server error, CFF retries the selected model, then tries Gemini 3.1 Flash-Lite. It shows which model produced the draft.

Use `docker logs --follow --tail 50 --timestamps cff` to see Gemini attempts, HTTP status, timing, and connection error codes. The log omits keys and receipt contents. Under **My spending**, **Months with spending** lists the months that have visible transactions. Expenses are saved under the date shown in the form. A scanned date from another month only applies when you choose it, and saving keeps the dashboard on the month you were viewing.

## Weekly Gmail bill import

CFF checks approved senders in your dedicated Gmail account once every seven days. The first check happens when the configured container starts. It examines matching mail from the last 90 days, including the message text and supported PDF attachments. The full bill goes in the month of its printed due date. Ambiguous bills or different amounts for the same bill and month appear as **Review** in **Shared bills → Bills from Gmail**. Review the original email and enter the amount manually if needed. Imported bills stay unassigned until you select who actually paid. A manual **Check now** also starts a new seven-day interval.

1. Sign in to the dedicated bills account. In [Google Cloud Console](https://console.cloud.google.com/), enable the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com). Configure the OAuth audience for your own use. If the OAuth app is External and in Testing mode, Google may expire its Gmail refresh token after seven days. Refer to [Google’s audience settings](https://support.google.com/cloud/answer/15549945) and [refresh token rules](https://developers.google.com/identity/protocols/oauth2#expiration).
2. Create an OAuth client of type **Web application**. Register `https://developers.google.com/oauthplayground` as an authorized redirect URI. In [OAuth Playground](https://developers.google.com/oauthplayground/), open settings, enable **Use your own OAuth credentials**, and enter that client ID and secret. Authorize only `https://www.googleapis.com/auth/gmail.readonly` using the dedicated bills account. Select **Exchange authorization code for tokens** and copy the **Refresh token**.
3. Add these lines to `/mnt/user/appdata/cff/.gemini.env`. Use the exact addresses shown in the bills' From headers. Remove any unused sender rules.

```env
GMAIL_SYNC_ENABLED=true
GMAIL_CLIENT_ID=your-google-oauth-client-id
GMAIL_CLIENT_SECRET=your-google-oauth-client-secret
GMAIL_REFRESH_TOKEN=your-gmail-refresh-token
GMAIL_BILL_SENDERS={"gas":["gas-bills@example.com"],"electricity":["power-bills@example.com"],"water":["water-bills@example.com"],"internet":["internet-bills@example.com"]}
```

Keep `.gemini.env` on Unraid. It contains credentials. CFF reads the approved mail and processes bill text and PDFs locally. It does not follow billing portal links or send Gmail contents to Gemini. Password-protected PDFs and unclear amounts or due dates may need manual entry.

Rebuild and recreate the container using the preceding Unraid commands. Then open **Shared bills → Bills from Gmail** to see the check status and next scheduled run.

Use **Sign out** in the desktop sidebar or mobile navigation. CFF respects your device's reduced-motion setting.
