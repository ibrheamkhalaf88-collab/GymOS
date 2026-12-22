// The address older links and app versions open for "activate". Accounts are
// opened by the admin only: this page has no code box and no trial button.
import { contactLink, getAccess, FULL } from "./access.js";

if (getAccess(true).state === FULL) location.replace("app.html");
document.getElementById("contactBtn").href = contactLink();
