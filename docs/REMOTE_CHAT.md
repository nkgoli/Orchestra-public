# Access project chat from your phone

Phone access lets a paired browser use one project’s chat while its agents run on your Windows computer. Keep that computer awake and online with Orchestra running. Use a gateway you control or trust with the chat content it relays.

## Deploy the gateway

The project includes a [Docker Compose configuration](../deploy/remote-chat-gateway/compose.yaml) for one gateway with Caddy providing HTTPS. On a Linux server with Docker Compose installed, point a DNS name at the server and make TCP ports 80 and 443 reachable. From a checkout on that server:

1. Open `deploy/remote-chat-gateway`.
2. Generate a 32-to-256-character random enrollment key without spaces in a password manager. Keep a copy for the Windows app. In Bash, enter it at the hidden prompt:

   ```bash
   umask 077
   read -rsp "Enrollment key: " orchestra_key
   printf '%s' "$orchestra_key" > enrollment-key.txt
   unset orchestra_key
   sudo chown 1000:1000 enrollment-key.txt
   ```

3. Replace `chat.example.com` with your DNS name and start the gateway:

   ```bash
   ORCHESTRA_GATEWAY_DOMAIN=chat.example.com docker compose up -d --build
   ```

Open your HTTPS address. It should show the pairing page. The gateway holds its connection state in memory, so run a single instance. The desktop establishes an outbound connection to it.

## Pair the phone

1. In Orchestra, open **Settings → Phone access**, enter the server’s HTTPS origin and select **Save address**.
2. Select **Enter key…** and enter the enrollment key in the Windows secure prompt.
3. Open the project, select **Phone** in the toolbar and choose **Turn on phone access**. Scan the QR code with your phone and open the link.
4. Confirm the phone appears under **Paired phones**. Use **Disconnect** to remove one phone or **Turn off phone access** to end the session.

Pairing links are short-lived and single-use. If the gateway restarts, turn phone access on again and pair with a new link.
