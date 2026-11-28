# School Bell Control

A static, mobile-friendly MQTT dashboard for an Arduino R4 Minima school bell controller with an ESP32 MQTT bridge. The dashboard talks to the broker over secure WebSockets; it never connects to the Arduino or ESP32 directly. The bell controller keeps its schedule locally, so scheduled ringing continues if the internet or broker is unavailable.

## Files and requirements

- `index.html`, `style.css`, `app.js`, and `config.js` are served as static files.
- MQTT.js is loaded from a pinned CDN release (`mqtt@5.10.4`). It is the only library.
- No package install, build step, backend, or deployment-time environment variables are required.
- See [PROTOCOL.md](./PROTOCOL.md) for the ESP32 firmware contract.

## Configure EMQX Serverless

1. Sign in to [EMQX Cloud](https://www.emqx.com/en/cloud) and create an **EMQX Serverless** deployment. Choose a region near the school and wait for the deployment to become available.
2. Open the deployment details and copy its hostname only (do not include `wss://`, a port, or a path).
3. Create a dedicated authentication username and strong password in the deployment's access control settings. Save the password in a password manager; do not put it into `config.js` or any website file.
4. The dashboard defaults in `config.js` to secure WebSockets (`wss`), port `8084`, path `/mqtt`. If your deployment specifies different values, update those non-secret config defaults before publishing the static files.
5. Create or update broker access controls so the browser credentials can subscribe to `schoolbell/<deviceId>/{online,status,bells,holidays,resp}` and publish to `schoolbell/<deviceId>/cmd`. Restrict device credentials to publish its state topics, subscribe to its command topic, and connect only as the intended device where the broker supports those controls.
6. Configure the ESP32 with the broker's secure endpoint, its own credentials, client identifier, device topic prefix and retained Last Will (`offline` on `schoolbell/<deviceId>/online`). Publish retained `online` after connecting. Implement the remaining contract in `PROTOCOL.md`.
7. Test with the dashboard's device ID matching the ESP32 firmware (default `school1`). Confirm the broker shows the expected subscriptions and publications.

The static site cannot keep broker credentials secret from the person using their browser. Use per-user credentials and broker ACLs, never embed a shared administrator credential in the site, and use TLS.

## Run locally with VS Code Live Server

1. Open this folder in VS Code.
2. Install the **Live Server** extension if it is not already installed.
3. Right-click `index.html` and choose **Open with Live Server**.
4. Enter the broker hostname only, MQTT username/password and device ID on the login screen, then select **Connect securely**. The WebSocket protocol, port and path come from `config.js`.
5. Test the layout without hardware by opening the Live Server URL with `?ayushprotocol=1`, for example `http://127.0.0.1:5500/?ayushprotocol=1`. Mock mode runs only in the page and does not send anything to a broker.

Use a local static server rather than opening `index.html` directly from disk. Browsers and MQTT brokers must also permit secure WebSocket access from the site's origin.

## Deploy to Netlify

1. Create a Git repository containing these files, or use Netlify's manual deploy to upload the folder.
2. In Netlify, choose **Add new site → Import an existing project** and select the repository, or drag the folder into the manual deploy area.
3. Leave the build command empty and set the publish directory to the project root (the folder containing `index.html`).
4. Deploy. Open the generated HTTPS URL, enter broker settings and connect. No broker credentials belong in Netlify environment variables because this is a browser-only static app.

## Deploy to GitHub Pages

1. Push the static files to a GitHub repository.
2. In the repository, open **Settings → Pages**.
3. Choose **Deploy from a branch**, select the branch and `/ (root)` (or the directory containing `index.html`), then save.
4. Wait for the Pages URL to become available. Open it over HTTPS and connect using the browser login form.

The app also works on Firebase Hosting: initialize Hosting for the project, set the public directory to the folder containing `index.html`, configure it as a single-page/static site without a build command, and deploy. There are no client-side routes that require a rewrite.

## Browser storage and operation

- Broker host, port, path, username, password and active device ID are held in `sessionStorage` during the tab session. The password is never written to local storage or source.
- The optional “Remember device ID” choice stores only the device ID in `localStorage`.
- Theme, time display, presets and the last 200 activity records are stored locally in the browser.
- Logout disconnects from MQTT and clears the active session credentials.
- `?ayushprotocol=1` bypasses broker authentication and simulates device status, retained data and command responses. It is for UI testing only.

## Limitations and safety

The browser can only control the device while it has a broker connection and the device is online. Broker acknowledgements do not replace firmware validation, local EEPROM persistence, or safe operation. Keep the controller's clock, schedule, and relay behavior independent of this website.
