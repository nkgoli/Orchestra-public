/** ADR-345/UI-174: mount only the remote main chat; pairing and appearance stay in memory. */
import { createRoot } from "react-dom/client";
import { RemoteChatApp } from "./remote-chat/RemoteChatApp.js";
import { consumePairingFragment } from "./remote-chat/pairing.js";
import "./ui/orchestra.css";
import "./remote-chat/remote-chat.css";

const pairingToken = consumePairingFragment(window.location, window.history);
document.body.classList.add("remote-chat-host");
document.documentElement.classList.add("remote-chat-host");
const theme = window.matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => { document.documentElement.dataset.theme = theme.matches ? "dark" : "light"; };
applyTheme();
theme.addEventListener("change", applyTheme);
const root = document.getElementById("root");
if (root === null) throw new Error("REMOTE_CHAT_ROOT_MISSING");
createRoot(root).render(<RemoteChatApp initialPairingToken={pairingToken} />);
