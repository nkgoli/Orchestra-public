# Phone access

Phone access lets your phone's browser use one project's chat while its agents keep running on your Windows computer. Tasks, files and keys stay on the computer; the phone sees the conversation with the Agent.

It works through a small **gateway** server that you run. Your computer connects out to the gateway, and your phone connects to the gateway, so nothing on your computer is opened to the internet.

```mermaid
flowchart LR
    phone["Your phone<br/>browser"] -- "HTTPS" --> gw["Your gateway<br/>(you deploy it)"]
    pc["Orchestra on your<br/>Windows computer"] -- "outbound connection,<br/>enrollment key" --> gw
    pc --- work[("Tasks, files, keys<br/>stay here")]
```

The gateway relays chat content, so run it on a server you control or trust with that content. Keep the computer awake and online with Orchestra running.

## Deploy the gateway

The repository includes two ready configurations in [`deploy/remote-chat-gateway`](../../deploy/remote-chat-gateway). The gateway keeps its connection state in memory, so always run exactly one instance.

### With Docker Compose and Caddy

On a Linux server with Docker Compose, point a DNS name at the server and make TCP ports 80 and 443 reachable. Caddy gets and renews the HTTPS certificate. From a checkout on that server:

1. Open `deploy/remote-chat-gateway`.
2. Generate a random enrollment key of 32 to 256 characters, without spaces, in a password manager. Keep a copy for the Windows app. In Bash, enter it at the hidden prompt:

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

`enrollment-key.txt` is never committed. Open your HTTPS address; it should show the pairing page.

### With Fly.io

[`fly.toml`](../../deploy/remote-chat-gateway/fly.toml) runs the gateway on one always-on Fly.io machine, with Fly's edge handling HTTPS. Set the gateway's public origin, `ORCHESTRA_REMOTE_CHAT_PUBLIC_ORIGIN`, and its enrollment key, `ORCHESTRA_REMOTE_CHAT_ENROLLMENT_KEY`, as Fly secrets, never as values in the file. Then deploy from the repository root:

```bash
fly deploy . --config deploy/remote-chat-gateway/fly.toml --dockerfile deploy/remote-chat-gateway/Dockerfile --app <your-app> --ha=false
```

Keep exactly one machine; never scale it out.

## Connect Orchestra to the gateway

1. In Orchestra, open **Settings → Phone access**. Enter the gateway's HTTPS address, such as `https://chat.example.com`, and select **Save address**.
2. Select **Enter key…** and type the enrollment key into the Windows secure prompt. It's saved in Windows Credential Manager and never shown again.

## Pair your phone

1. Open the project and select **Use on phone** in the toolbar.
2. Select **Turn on phone access**.
3. Scan the QR code with your phone's camera, or **Copy link** and open it on the phone.
4. Check that the phone appears under **Paired phones**.

A pairing code works once and expires quickly; select **New code** to pair another phone. A phone stays paired for an hour, or until its page is reloaded. **Disconnect** removes one phone, and **Turn off phone access** ends phone access for the project.

Phone access serves one project at a time. If it's on for another project, select **Use this project instead**.

## If it doesn't work

| Message | Fix |
| --- | --- |
| Set the server address and key in Settings first. | Complete [Connect Orchestra to the gateway](#connect-orchestra-to-the-gateway). |
| The server didn't answer. | Check the address in **Settings → Phone access** and that the gateway is running. |
| The server refused the key. | Enter the gateway's enrollment key again with **Replace key…**. |
| The server restarted or ended this computer's access. | Turn phone access on again and pair your phone again. |
| The code was used or expired. | Select **New code**. |

## Related

- [Security model](../architecture/security-model.md#remote-access)
- [Settings → Phone access](../reference/settings.md#phone-access)
