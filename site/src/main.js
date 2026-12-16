import {
  AmmoraDataApiClient, ammoraRouteDeployments, getAmmoraRouteDeployment,
  buildV3NativePoolExactInput, buildV3PoolExactInputForNative, TAMM_GIWA_SEPOLIA_WETH,
} from "@ammora-protocol/sdk";
import {
  createPublicClient, createWalletClient, custom, defineChain, encodeFunctionData, erc20Abi, fallback,
  formatEther, formatUnits, getAddress, http, isAddress, parseEther, parseUnits, zeroAddress,
} from "viem";
import { WETH_ABI, WETH_ADDRESS, parseLaunchForm, planLaunch, tokenFromReceipt } from "./launch.js";

/* ===== TOKEN LIST: to add a coin, add ONE line here =====
   address: null means the native coin (ETH). A token that can be swapped against ETH also needs its
   pool, the native router that executes the swap, and quoteToken (the wrapped native token the pool is priced in). */
const TOKEN_LIST = [
  { symbol: "ETH",  name: "Ether (native)", address: null, decimals: 18, icon: "⟠" },
  { symbol: "tAMM", name: "tAmm Coin", address: "0x10b3cc2fc981277ada576891cf649d0aba768b06", decimals: 6, icon: "🪙", tag: "Graduated pool",
    pool: "0x1EF92A6a9BB4bBed2b385Dd5E688F88e7965BCf8", router: "0x4FC91b90087288520A7bB4aA7Ab5441bb4E9C496", quoteToken: TAMM_GIWA_SEPOLIA_WETH },
  // { symbol: "ABC", name: "My coin", address: "0x...", decimals: 18, icon: "🐙", pool: "0x...", router: "0x...", quoteToken: "0x..." },
];
const norm = (a) => (a ? getAddress(a.toLowerCase()) : null);
const TOKENS = TOKEN_LIST.map((t) => ({ ...t, native: !t.address, address: norm(t.address), pool: norm(t.pool), router: norm(t.router), quoteToken: norm(t.quoteToken) }));

/* pool view used for the price: quoteExactIn(tokenIn, amountIn) returns the amount out */
const POOL_ABI = [{ type: "function", name: "quoteExactIn", stateMutability: "view",
  inputs: [{ name: "tokenIn", type: "address" }, { name: "amountIn", type: "uint256" }], outputs: [{ name: "amountOut", type: "uint256" }] }];

const CHAIN_ID = 91342;
const FALLBACK_RPC = "https://sepolia-rpc-flashblocks.giwa.io"; // second official GIWA Sepolia endpoint
const RPC_TIMEOUT_MS = 15000;   // every price request gives up after 15 s, then the Retry button appears
const D = getAmmoraRouteDeployment(ammoraRouteDeployments, CHAIN_ID);
const RPC_URLS = [D.rpcUrls[0], FALLBACK_RPC];
const chain = defineChain({ id: D.chainId, name: D.chainName, nativeCurrency: D.nativeCurrency,
  rpcUrls: { default: { http: RPC_URLS } }, blockExplorers: { default: { name: "Explorer", url: D.blockExplorerUrl } } });
// each endpoint gets 7 s, so the primary plus the fallback fit inside the 15 s limit
const pub = createPublicClient({ chain, transport: fallback(RPC_URLS.map((u) => http(u, { timeout: 7000, retryCount: 0 })), { retryCount: 0 }) });
const GAS_RESERVE = parseEther("0.0005"); // "Max" keeps this much ETH for gas

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
function pickProvider() { // window.ethereum, or the Rabby entry when several wallets share it
  const p = window.ethereum;
  if (p?.providers?.length) return p.providers.find((x) => x.isRabby) ?? p.providers[0];
  return p ?? window.rabby ?? null;
}
let eth = pickProvider();
let account = null, wallet = null, walletChain = null;

const short = (a) => `${a.slice(0, 6)}...${a.slice(-4)}`;
const explorer = (path) => `${D.blockExplorerUrl.replace(/\/$/, "")}/${path}`;
const errText = (e) => (e?.code === 4001 || /user rejected|denied/i.test(e?.message ?? "") ? "Request rejected in the wallet." : e?.shortMessage ?? e?.message ?? String(e));
const fmt = (v) => { const n = Number(v); return Number.isFinite(n) ? n.toLocaleString("en-US", { maximumSignificantDigits: 7 }) : String(v); };
const fmtBal = (v) => { const n = Number(v); return Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 6 }) : String(v); };
const withTimeout = (p, ms, text) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(text)), ms))]);

/* status line, optionally with a link (built with DOM nodes, never innerHTML) */
function msg(text, cls = "", link = null) {
  const m = $("msg"); m.className = `status ${cls}`; m.replaceChildren(document.createTextNode(text));
  if (link) { const a = el("a", null, link.text); a.href = link.href; a.target = "_blank"; a.rel = "noopener"; m.append(document.createTextNode(" "), a); }
}
let retryFn = null;
const hideRetry = () => { retryFn = null; $("retry").hidden = true; };
const showRetry = (fn) => { retryFn = fn; $("retry").hidden = false; };
$("retry").onclick = () => retryFn?.();

/* ---------- token metadata: listed tokens come from the config, custom tokens are read from the contract ---------- */
const meta = new Map(TOKENS.filter((t) => t.address).map((t) => [t.address.toLowerCase(), { decimals: t.decimals, symbol: t.symbol, name: t.name }]));
const tokenMeta = async (a) => {
  const k = a.toLowerCase();
  if (meta.has(k)) return meta.get(k);
  let decimals;
  try { decimals = await pub.readContract({ address: a, abi: erc20Abi, functionName: "decimals" }); }
  catch (e) {
    if (/returned no data/i.test(e?.message ?? "")) throw new Error(`${short(a)} is not a token contract on GIWA Sepolia. Check the address.`);
    throw e;
  }
  const [symbol, name] = await Promise.all(["symbol", "name"].map((f) => pub.readContract({ address: a, abi: erc20Abi, functionName: f }).catch(() => null)));
  const m = { decimals, symbol: symbol ?? short(a), name: name ?? "Token" };
  meta.set(k, m);
  return m;
};

/* ---------- token picker (dropdown with icon, symbol and name) ---------- */
const SIDES = ["From", "To"];
const st = { From: { index: 0 }, To: { index: 1 } };  // index in TOKENS, or -1 for a custom token. Start with ETH to tAMM.
const customMeta = { From: null, To: null };
const ui = (s) => ({ root: $("pick" + s), box: $("custom" + s), addr: $("addr" + s), info: $("info" + s) });
function tokenOf(s) {
  const i = st[s].index;
  if (i >= 0) return TOKENS[i];
  const m = customMeta[s], a = ui(s).addr.value.trim();
  return m && isAddress(a) ? { custom: true, native: false, address: norm(a), symbol: m.symbol, name: m.name, decimals: m.decimals } : null;
}
const closeMenus = () => {
  for (const m of document.querySelectorAll(".menu")) m.hidden = true;
  for (const b of document.querySelectorAll(".pickbtn")) b.setAttribute("aria-expanded", "false");
};
function renderPicker(s) {
  const { root, box } = ui(s), i = st[s].index, t = i >= 0 ? TOKENS[i] : null;
  root.querySelector(".pickbtn").replaceChildren(el("span", "ti", t ? t.icon : "➕"), el("span", "ts", t ? t.symbol : (customMeta[s]?.symbol ?? "Custom")), el("span", "chev", "▾"));
  box.classList.toggle("show", i < 0);
}
function buildPicker(s) {
  const btn = el("button", "pickbtn"); btn.type = "button";
  btn.setAttribute("aria-haspopup", "listbox"); btn.setAttribute("aria-expanded", "false"); btn.setAttribute("aria-label", s === "From" ? "Choose the token to pay with" : "Choose the token to receive");
  const menu = el("ul", "menu"); menu.setAttribute("role", "listbox"); menu.hidden = true;
  const add = (i, icon, symbol, name) => {
    const li = el("li", "opt"); li.setAttribute("role", "option"); li.tabIndex = 0;
    const tm = el("span", "tm"); tm.append(el("b", null, symbol), el("small", null, name));
    li.append(el("span", "ti", icon), tm);
    const pick = () => { st[s].index = i; renderPicker(s); closeMenus(); if (i < 0) ui(s).addr.focus(); refreshBalances(); schedule(); };
    li.onclick = pick;
    li.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } };
    menu.append(li);
  };
  TOKENS.forEach((t, i) => add(i, t.icon, t.symbol, t.name));
  add(-1, "➕", "Custom token", "Paste a contract address");
  btn.onclick = (e) => { e.stopPropagation(); const open = menu.hidden; closeMenus(); menu.hidden = !open; btn.setAttribute("aria-expanded", String(open)); };
  ui(s).root.replaceChildren(btn, menu);
  renderPicker(s);
}
document.addEventListener("click", (e) => { if (!e.target.closest(".picker")) closeMenus(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenus(); });

/* after a valid address is pasted, read symbol, name and decimals from the contract and show them */
async function readCustom(s) {
  const { addr, info } = ui(s), a = addr.value.trim();
  customMeta[s] = null; renderPicker(s); info.textContent = "";
  if (!a) return;
  if (!isAddress(a)) { if (a.length >= 42) info.textContent = "Invalid address. Check the characters and capital letters."; return; }
  info.textContent = "Reading token...";
  try {
    const m = await tokenMeta(a);
    if (addr.value.trim() !== a) return;
    customMeta[s] = m; renderPicker(s);
    info.textContent = `${m.symbol} · ${m.name} · ${m.decimals} decimals`;
    refreshBalances(); schedule();
  } catch (e) {
    console.error("Custom token read failed:", e);
    const t = e?.message ?? "";
    if (addr.value.trim() === a) info.textContent = /not a token contract/.test(t) ? t : "Could not read this token. Check the address and your connection.";
  }
}

$("flip").onclick = () => {
  [st.From, st.To] = [st.To, st.From];
  [customMeta.From, customMeta.To] = [customMeta.To, customMeta.From];
  const a = ui("From"), b = ui("To");
  [a.addr.value, b.addr.value] = [b.addr.value, a.addr.value];
  [a.info.textContent, b.info.textContent] = [b.info.textContent, a.info.textContent];
  SIDES.forEach(renderPicker);
  refreshBalances(); schedule();
};

/* ---------- slippage: quick buttons plus a custom input ---------- */
const syncChips = () => { for (const b of document.querySelectorAll(".sbtn")) b.classList.toggle("on", Number(b.dataset.v) === Number($("slip").value)); };
for (const b of document.querySelectorAll(".sbtn")) b.onclick = () => { $("slip").value = b.dataset.v; syncChips(); schedule(); };
$("slip").addEventListener("input", syncChips);
function readSlippageBps() {
  const slip = Number($("slip").value);
  if (!(slip > 0 && slip <= 50)) throw new Error("Slippage must be between 0 and 50 percent.");
  return Math.round(slip * 100);
}
function readAmount() {
  const v = $("amt").value.trim().replace(",", ".");
  if (!v) return null;
  if (!/^(\d+\.?\d*|\.\d+)$/.test(v)) throw new Error("Enter a valid number, for example 0.1");
  return Number(v) > 0 ? v : null;
}

/* ---------- which pool does the current pair use? Only ETH pairs with a configured pool can be priced ---------- */
function pairOf() {
  const a = tokenOf("From"), b = tokenOf("To");
  if (!a || !b) return { error: "Pick or paste both tokens to see a price." };
  if (a.native === b.native && (a.native || a.address === b.address)) return { error: "Choose two different tokens." };
  const token = a.native ? b : b.native ? a : null;
  if (!token) return { error: "Only ETH pairs are available. Choose ETH on one side." };
  if (!token.pool || !token.router) return { error: `No Ammora pool is configured for ${token.symbol}. Add its pool and router to TOKEN_LIST at the top of main.js.` };
  return { buying: a.native, token, pool: token.pool, router: token.router, from: a, to: b };
}
const quoteRaw = (pair, amountIn) => withTimeout(
  pub.readContract({ address: pair.pool, abi: POOL_ABI, functionName: "quoteExactIn", args: [pair.buying ? pair.token.quoteToken : pair.token.address, amountIn] }),
  RPC_TIMEOUT_MS, "The RPC did not answer within 15 seconds.");

/* ---------- price estimate: no wallet needed, updates 300 ms after the last keystroke ---------- */
/* shrink the font of an amount field until the whole number fits next to the token button */
const fit = (inp) => {
  inp.style.fontSize = "";
  let fs = parseFloat(getComputedStyle(inp).fontSize);
  while (inp.scrollWidth > inp.clientWidth && fs > 13) { fs -= 1; inp.style.fontSize = fs + "px"; }
};
const setOut = (v) => { const o = $("amountTo"); o.value = v; fit(o); };
const setInfo = (d) => { $("info").hidden = !d; if (d) { $("iRate").textContent = d.rate; $("iMin").textContent = d.min; $("iSlip").textContent = d.slip; } };
let seq = 0;
async function runQuote(keepStatus = false) { // keepStatus: do not wipe the transaction status after a swap
  const my = ++seq, out = $("amountTo"), live = () => my === seq;
  const reset = (t = "", cls = "") => { if (live()) { setOut(""); setInfo(null); if (!keepStatus || t) msg(t, cls); } };
  hideRetry();
  let amtStr;
  try { amtStr = readAmount(); } catch (e) { return reset(e.message, "er"); }
  if (!amtStr) return reset();
  const pair = pairOf();
  if (pair.error) return reset(pair.error, /Choose|Only ETH|No Ammora/.test(pair.error) ? "er" : "");
  try {
    setOut("..."); setInfo(null); if (!keepStatus) msg("");
    const bps = readSlippageBps();
    const amountIn = parseUnits(amtStr, pair.from.decimals);
    const outRaw = await quoteRaw(pair, amountIn);
    if (!live()) return; // a newer keystroke has started another request
    const outHuman = formatUnits(outRaw, pair.to.decimals);
    setOut(fmt(outHuman));
    setInfo({ rate: `1 ${pair.from.symbol} ≈ ${fmt(Number(outHuman) / Number(amtStr))} ${pair.to.symbol}`,
      min: `${fmt(formatUnits((outRaw * BigInt(10000 - bps)) / 10000n, pair.to.decimals))} ${pair.to.symbol}`, slip: `${bps / 100}%` });
  } catch (e) {
    console.error("Quote failed:", e);
    if (!live()) return;
    reset(`Quote failed: ${errText(e)}`, "er"); showRetry(runQuote);
  }
}
let timer;
const schedule = () => { clearTimeout(timer); timer = setTimeout(runQuote, 300); };
for (const id of ["amt", "slip", "addrFrom", "addrTo"]) $(id).addEventListener("input", schedule);
$("amt").addEventListener("input", () => fit($("amt")));
window.addEventListener("resize", () => { fit($("amt")); fit($("amountTo")); });
for (const s of SIDES) ui(s).addr.addEventListener("input", () => readCustom(s));

/* ---------- wallet: connection, network, balances (all through the wallet provider) ---------- */
function setAccount(a) {
  account = a ? norm(a) : null; // checksummed form, whatever case the wallet returns
  wallet = account ? createWalletClient({ account, chain, transport: custom(eth) }) : null;
  updateWalletUi();
}
function updateWalletUi() { // one place renders the wallet state for the header, the swap card and the launch page
  const wrong = !!account && walletChain !== CHAIN_ID;
  $("lCreate").textContent = !account ? "Connect wallet to create" : wrong ? "Switch to GIWA Sepolia" : "Create Token";
  const c = $("connect");
  c.querySelector(".wl").textContent = account ? short(account) : "Connect wallet";
  c.querySelector(".ws").textContent = account ? `${account.slice(0, 4)}…${account.slice(-2)}` : "Connect";
  $("switchNet").hidden = true;
  $("swap").textContent = !account ? "Connect wallet to swap" : wrong ? "Switch network" : "Swap";
}
async function syncChain() {
  try { walletChain = parseInt(await eth.request({ method: "eth_chainId" }), 16); }
  catch (e) { console.error("eth_chainId failed:", e); walletChain = null; }
  updateWalletUi();
}
async function switchChain() {
  const hex = "0x" + CHAIN_ID.toString(16);
  try {
    try { await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] }); }
    catch (e) {
      if (e?.code !== 4902 && !/unrecognized chain|not been added|add the chain/i.test(e?.message ?? "")) throw e;
      await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: hex, chainName: D.chainName,
        nativeCurrency: D.nativeCurrency, rpcUrls: RPC_URLS, blockExplorerUrls: [D.blockExplorerUrl] }] });
    }
    await syncChain(); refreshAll();
  } catch (e) { console.error("Network switch failed:", e); msg(`Could not switch network: ${errText(e)}`, "er"); }
}
async function connectWallet() {
  eth = eth ?? pickProvider(); bindWalletEvents();
  if (!eth) { msg("No wallet found. Install Rabby, MetaMask or another browser wallet.", "er"); return; }
  try {
    const accs = await eth.request({ method: "eth_requestAccounts" });
    setAccount(accs[0]); await syncChain();
    refreshAll(); // loads on its own, it does not wait for the price or anything else
    walletChain === CHAIN_ID ? msg("Wallet connected to GIWA Sepolia.", "ok") : msg("Wallet connected, but it is on another network. Switch to GIWA Sepolia.", "er");
  } catch (e) { console.error("Wallet connection failed:", e); msg(`Wallet error: ${errText(e)}`, "er"); }
}
$("connect").onclick = connectWallet;
$("switchNet").onclick = switchChain;
let boundProvider = null;
function bindWalletEvents() {
  if (!eth?.on || boundProvider === eth) return;
  boundProvider = eth;
  eth.on("accountsChanged", (accs) => { setAccount(accs?.[0] ?? null); refreshAll(); });
  eth.on("chainChanged", async () => { await syncChain(); refreshAll(); });
}
function restoreWallet() { // pick up a wallet that is already connected to this site, without a popup
  if (!eth) return;
  eth.request({ method: "eth_accounts" }).then(async (accs) => {
    if (accs?.[0]) { setAccount(accs[0]); await syncChain(); refreshAll(); }
  }).catch((e) => console.error("eth_accounts failed:", e));
}
window.addEventListener("ethereum#initialized", () => { eth = pickProvider(); bindWalletEvents(); restoreWallet(); }, { once: true });

const balances = { From: null, To: null };
async function balanceOf(t) {
  if (t.native) return BigInt(await eth.request({ method: "eth_getBalance", params: [account, "latest"] }));
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account] });
  return BigInt(await eth.request({ method: "eth_call", params: [{ to: t.address, data }, "latest"] }));
}
function renderBalances() {
  for (const s of SIDES) {
    const t = tokenOf(s), b = balances[s];
    $("bal" + s).textContent = t && b != null ? `Balance: ${fmtBal(t.native ? formatEther(b) : formatUnits(b, t.decimals))} ${t.symbol}` : "";
  }
  $("maxBtn").hidden = $("pcts").hidden = !(balances.From > 0n);
}
let balSeq = 0;
function refreshAll() { refreshBalances(); refreshPortfolio(); }
async function refreshBalances() {
  const my = ++balSeq;
  $("balErr").hidden = true; balances.From = balances.To = null; renderBalances();
  if (!eth || !account || walletChain !== CHAIN_ID) return;
  const toks = SIDES.map(tokenOf);
  const res = await Promise.allSettled(toks.map((t) => (t ? balanceOf(t) : Promise.resolve(null))));
  if (my !== balSeq) return;
  const errs = [];
  res.forEach((r, i) => {
    if (r.status === "fulfilled") balances[SIDES[i]] = r.value;
    else { console.error(`Balance read failed (${toks[i]?.symbol}):`, r.reason); errs.push(`${toks[i]?.symbol ?? "token"}: ${errText(r.reason)}`); }
  });
  renderBalances();
  if (errs.length) { $("balErrText").textContent = `Could not read the balance. ${errs.join(" | ")}`; $("balErr").hidden = false; }
}
$("balRetry").onclick = refreshBalances;
$("maxBtn").onclick = () => {
  const t = tokenOf("From"), b = balances.From;
  if (!t || b == null) return;
  const v = t.native ? (b > GAS_RESERVE ? b - GAS_RESERVE : 0n) : b; // ETH: keep a little for gas
  $("amt").value = t.native ? formatEther(v) : formatUnits(v, t.decimals);
  fit($("amt")); schedule();
};

/* ---------- swap, built with the Ammora SDK ---------- */
async function sendAndWatch(label, send) {
  const hash = await send();
  const link = { href: explorer(`tx/${hash}`), text: "View transaction" };
  msg(`${label} pending...`, "", link);
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 180000 });
  if (r.status !== "success") { msg(`${label} failed: the transaction reverted.`, "er", link); const e = new Error("reverted"); e.reported = true; throw e; }
  msg(`${label} confirmed.`, "ok", link);
  return r;
}
let busy = false;
async function doSwap() {
  if (!account) return connectWallet();
  if (walletChain !== CHAIN_ID) return switchChain();
  if (busy) return;
  busy = true; $("swap").disabled = true;
  try {
    const pair = pairOf(); if (pair.error) throw new Error(pair.error);
    const amtStr = readAmount(); if (!amtStr) throw new Error("Enter an amount first.");
    const bps = readSlippageBps();
    const amountIn = parseUnits(amtStr, pair.from.decimals);
    if (balances.From != null && amountIn > balances.From) throw new Error(`Not enough ${pair.from.symbol} in your wallet.`);
    msg("Getting a fresh price...");
    const quoted = await quoteRaw(pair, amountIn);
    const minOut = (quoted * BigInt(10000 - bps)) / 10000n; // the slippage setting protects the minimum received
    if (!confirm(`Swap ${amtStr} ${pair.from.symbol} for at least ${fmt(formatUnits(minOut, pair.to.decimals))} ${pair.to.symbol} on GIWA Sepolia TESTNET?\nRouter: ${short(pair.router)}`)) { msg(""); return; }
    $("swap").textContent = "Swapping..."; $("swapcard").classList.add("swapping");
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 20 * 60);
    let tx;
    if (pair.buying) { // ETH to token
      const { data, value } = buildV3NativePoolExactInput(pair.pool, amountIn, minOut, account, deadline, zeroAddress);
      tx = { to: pair.router, data, value };
    } else {           // token to ETH: the router needs an allowance first
      const allowance = await pub.readContract({ address: pair.token.address, abi: erc20Abi, functionName: "allowance", args: [account, pair.router] });
      if (allowance < amountIn) {
        msg(`Approve ${pair.token.symbol} in your wallet...`);
        await sendAndWatch("Approval", () => wallet.writeContract({ account, chain, address: pair.token.address, abi: erc20Abi, functionName: "approve", args: [pair.router, amountIn] }));
      }
      const { data } = buildV3PoolExactInputForNative(pair.pool, pair.token.address, amountIn, minOut, account, deadline, zeroAddress);
      tx = { to: pair.router, data, value: 0n };
    }
    try { await pub.estimateGas({ account, ...tx }); } // surfaces the real revert reason before anything is sent
    catch (e) { console.error("Swap simulation failed:", e); msg(`The swap would fail: ${errText(e)}`, "er"); return; }
    await sendAndWatch("Swap", () => wallet.sendTransaction({ account, chain, ...tx }));
    blub();
    refreshAll(); runQuote(true);
  } catch (e) {
    console.error("Swap failed:", e);
    if (!e.reported) msg(`Swap failed: ${errText(e)}`, "er");
  } finally { busy = false; $("swapcard").classList.remove("swapping"); $("swap").disabled = false; updateWalletUi(); }
}
$("swap").onclick = doSwap;

/* ---------- pages (hash routing): #/ swap, #/launch placeholder, #/portfolio ---------- */
const ROUTES = { "": "swap", "/": "swap", "/launch": "launch", "/portfolio": "portfolio" };
function route() {
  const page = ROUTES[location.hash.replace(/^#/, "")] ?? "swap";
  for (const m of document.querySelectorAll("main.page")) m.hidden = m.dataset.page !== page;
  for (const a of document.querySelectorAll("[data-route]")) {
    if (a.dataset.route === page) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  closeSheet(); window.scrollTo(0, 0);
  if (page === "portfolio") refreshPortfolio();
}
window.addEventListener("hashchange", route);

/* ---------- use a token from a list in the swap form ---------- */
function toSwapCard() { $("swapcard").scrollIntoView({ behavior: "smooth" }); }
function goSwap(tokenIndex) { // ETH to a configured token
  st.From.index = TOKENS.findIndex((t) => t.native); st.To.index = tokenIndex;
  customMeta.From = customMeta.To = null;
  for (const s of SIDES) { ui(s).addr.value = ""; ui(s).info.textContent = ""; renderPicker(s); }
  refreshBalances(); schedule(); toSwapCard();
}
function goSwapAddress(address) { // ETH to a token that is not in TOKEN_LIST: it goes in as a custom token
  st.From.index = TOKENS.findIndex((t) => t.native); st.To.index = -1;
  customMeta.From = customMeta.To = null;
  ui("From").addr.value = ""; ui("From").info.textContent = ""; ui("To").addr.value = address;
  SIDES.forEach(renderPicker); readCustom("To"); refreshBalances(); schedule(); toSwapCard();
}
function pickRow(r) { closeSheet(); if (r.index >= 0) goSwap(r.index); else if (r.address) goSwapAddress(r.address); }

/* ---------- top tokens, 24h ----------
   Source: the Ammora Data API, SDK 0.3.9 searchAmmPools({ window: "24h", sortBy: "volume" }). If the API cannot be reached
   from the browser (blocked or offline) the card lists the tokens that have a pool in TOKEN_LIST, priced from the pool. */
const DATA_API = "https://ammora-giwa-sepolia-data.fly.dev";
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
let topRows = [], topNote = "";
const hueOf = (r) => { const s = r.address ?? r.symbol ?? "?"; return s.startsWith("0x") ? parseInt(s.slice(2, 8), 16) % 360 : [...s].reduce((n, c) => n + c.charCodeAt(0) * 7, 0) % 360; };
function avatarEl(r) {
  const a = el("div", "av", r.icon ?? (r.symbol?.[0]?.toUpperCase() ?? "?")), h = hueOf(r);
  a.style.background = `linear-gradient(135deg,hsl(${h} 85% 84%),hsl(${(h + 70) % 360} 85% 76%))`;
  return a;
}
function rowEl(r) {
  const b = el("button", "trow"); b.type = "button"; b.setAttribute("aria-label", `Swap ETH for ${r.symbol}`);
  const nm = el("span", "tn"); nm.append(el("b", null, r.symbol), el("small", null, r.name ?? ""));
  const v = el("span", "tv"); v.append(el("b", null, r.priceText ?? r.volText ?? "—")); if (r.priceTitle) v.title = r.priceTitle;
  if (r.priceText && r.volText) v.append(el("small", null, `Vol 24h ${r.volText}`));
  b.append(avatarEl(r), nm, v); b.onclick = () => pickRow(r);
  return b;
}
function renderTops() {
  const box = $("topRows"); box.replaceChildren();
  if (!topRows.length) box.append(el("p", "tnote", "No tokens to show yet 🐙"));
  for (const r of topRows.slice(0, 4)) box.append(rowEl(r));
  $("topNote").textContent = topNote; $("topNote").hidden = !topNote;
  const list = $("sheetRows"); list.replaceChildren(...topRows.map(rowEl));
  if (!topRows.length) list.append(el("p", "tnote", "No tokens to show yet 🐙"));
  $("sheetNote").textContent = topNote; $("sheetNote").hidden = !topNote;
}
const SUB = "₀₁₂₃₄₅₆₇₈₉";
function fmtPrice(v) { // very small prices as 0.0₈3947: the subscript is the number of zeros after the decimal point
  const n = Number(v);
  if (!(n > 0) || n >= 0.0001) return n.toLocaleString("en-US", { maximumSignificantDigits: 4 });
  const [mant, exp] = n.toExponential(3).split("e"), zeros = -Number(exp) - 1;
  return `0.0${[...String(zeros)].map((d) => SUB[d]).join("")}${mant.replace(".", "")}`;
}
async function onChainPrice(t) { // price of 1 token in ETH, read from its pool
  const raw = await withTimeout(pub.readContract({ address: t.pool, abi: POOL_ABI, functionName: "quoteExactIn", args: [t.address, 10n ** BigInt(t.decimals)] }), RPC_TIMEOUT_MS, "The RPC did not answer within 15 seconds.");
  return `${fmtPrice(formatEther(raw))} ETH`;
}
const fmtUsd = (n) => `$${fmtPrice(n)}`;
async function topFromAmmora() {
  const api = new AmmoraDataApiClient(DATA_API);
  const res = await withTimeout(api.searchAmmPools({ chainId: BigInt(CHAIN_ID), window: "24h", sortBy: "volume", direction: "desc", limit: 30 }), 12000, "The Ammora data API did not answer within 12 seconds.");
  const weth = TAMM_GIWA_SEPOLIA_WETH.toLowerCase(), seen = new Set(), rows = [];
  for (const { metrics: m } of res.items) {
    const wethIsBase = m.baseToken.toLowerCase() === weth, token = wethIsBase ? m.quoteToken : m.baseToken, key = token.toLowerCase();
    if (seen.has(key) || key === weth) continue;
    seen.add(key);
    const usd = wethIsBase ? m.price?.quoteTokenUsd : m.price?.baseTokenUsd;
    const vol = m.window?.volumeUsdE8 != null ? Number(BigInt(m.window.volumeUsdE8)) / 1e8 : null;
    const price = usd?.usable && usd.priceUsdE8 != null ? Number(BigInt(usd.priceUsdE8)) / 1e8 : null;
    rows.push({ address: norm(token), vol, price });
  }
  rows.sort((p, q) => (q.vol ?? -1) - (p.vol ?? -1));
  const top = rows.slice(0, 12);
  await Promise.all(top.slice(0, 8).map(async (r) => { // names and tickers come from the token contracts
    try { const t = await tokenMeta(r.address); r.symbol = t.symbol; r.name = t.name; } catch (e) { console.warn("Token info failed:", r.address, e?.message ?? e); }
  }));
  return top.map((r) => ({ symbol: r.symbol ?? short(r.address), name: r.name ?? "Token", icon: TOKENS.find((t) => t.address === r.address)?.icon ?? null, address: r.address,
    index: TOKENS.findIndex((t) => t.address === r.address), vol: r.vol, priceText: r.price != null ? fmtUsd(r.price) : null, volText: r.vol != null ? `$${compact.format(r.vol)}` : null }));
}
async function loadTops() {
  const pooled = TOKENS.map((t, i) => ({ t, i })).filter(({ t }) => t.address && t.pool && t.router)
    .map(({ t, i }) => ({ symbol: t.symbol, name: t.name, icon: t.icon, address: t.address, index: i, priceText: null, volText: null }));
  topRows = pooled; topNote = ""; renderTops();
  try {
    const rows = await topFromAmmora();
    if (rows.length) { topRows = rows; topNote = ""; renderTops(); return; }
    topNote = "Ammora has no trading volume for the last 24 hours yet. Showing tokens with an Ammora pool.";
  } catch (e) {
    console.warn("Ammora data API unavailable:", e?.message ?? e);
    topNote = "The Ammora data API could not be reached from this page. Showing tokens with an Ammora pool.";
  }
  renderTops();
  await Promise.all(topRows.map(async (r) => {
    try { r.priceText = await onChainPrice(TOKENS[r.index]); } catch (e) { console.warn("Price failed:", r.symbol, e); }
  }));
  renderTops();
}
let sheetOpener = null, sheetTimer = 0;
function openSheet() {
  sheetOpener = document.activeElement; clearTimeout(sheetTimer);
  const w = $("sheetWrap"); w.hidden = false; document.body.style.overflow = "hidden";
  requestAnimationFrame(() => w.classList.add("open")); $("sheetClose").focus();
}
function closeSheet() {
  const w = $("sheetWrap"); if (w.hidden) return;
  w.classList.remove("open"); document.body.style.overflow = "";
  sheetTimer = setTimeout(() => { w.hidden = true; }, 230); sheetOpener?.focus?.();
}
$("moreBtn").onclick = openSheet; $("sheetClose").onclick = closeSheet; $("scrim").onclick = closeSheet;
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });

/* ---------- portfolio: the tokens in the connected wallet ---------- */
const pf = { rows: [], loading: false, note: "", err: "" };
let pfSeq = 0;
async function explorerTokens(addr) { // best effort: other ERC-20 tokens the block explorer knows about (Blockscout API)
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(`${D.blockExplorerUrl.replace(/\/$/, "")}/api/v2/addresses/${addr}/token-balances`, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const out = [];
    for (const x of await res.json()) {
      try {
        const tk = x.token, a = tk?.address_hash ?? tk?.address, value = BigInt(x.value ?? "0");
        if (!isAddress(a ?? "") || value <= 0n || (tk.type && tk.type !== "ERC-20")) continue;
        out.push({ icon: "🪙", symbol: String(tk.symbol ?? short(a)).slice(0, 12), name: String(tk.name ?? "Token").slice(0, 40), address: norm(a), amount: fmtBal(formatUnits(value, Number(tk.decimals ?? 18))) });
      } catch { /* skip a malformed entry */ }
    }
    return out;
  } finally { clearTimeout(timer); }
}
async function refreshPortfolio() {
  const my = ++pfSeq;
  pf.rows = []; pf.err = ""; pf.note = ""; pf.loading = false; renderPortfolio();
  if (!eth || !account || walletChain !== CHAIN_ID) return;
  pf.loading = true; renderPortfolio();
  const res = await Promise.allSettled(TOKENS.map((t) => balanceOf(t)));
  if (my !== pfSeq) return;
  const rows = [], errs = [];
  res.forEach((r, i) => {
    const t = TOKENS[i];
    if (r.status === "fulfilled") rows.push({ icon: t.icon, symbol: t.symbol, name: t.name, address: t.address, amount: fmtBal(t.native ? formatEther(r.value) : formatUnits(r.value, t.decimals)) });
    else { console.error(`Portfolio balance failed (${t.symbol}):`, r.reason); errs.push(`${t.symbol}: ${errText(r.reason)}`); }
  });
  pf.rows = rows; pf.err = errs.length ? `Could not read some balances. ${errs.join(" | ")}` : ""; pf.loading = false; renderPortfolio();
  try {
    const extra = await explorerTokens(account);
    if (my !== pfSeq) return;
    for (const x of extra) if (!rows.some((r) => r.address === x.address)) rows.push(x);
  } catch (e) { console.warn("Explorer token list unavailable:", e?.message ?? e); if (my === pfSeq) pf.note = "Showing the tokens this site knows about."; }
  if (my === pfSeq) { pf.rows = rows; renderPortfolio(); }
}
function renderPortfolio() {
  const body = $("pfBody"); body.replaceChildren();
  $("pfSub").textContent = account ? `Wallet ${short(account)} on GIWA Sepolia` : "The tokens in your wallet on GIWA Sepolia.";
  const center = (text, label, fn) => {
    const c = el("div", "pcenter"); c.append(el("p", null, text));
    const b = el("button", "swap", label); b.type = "button"; b.onclick = fn; c.append(b); body.append(c);
  };
  if (!account) return center("Connect your wallet to see your tokens.", "Connect wallet", connectWallet);
  if (walletChain !== CHAIN_ID) return center("Your wallet is on another network.", "Switch to GIWA Sepolia", switchChain);
  if (pf.loading && !pf.rows.length) return body.append(el("p", "tnote", "Loading balances..."));
  for (const r of pf.rows) {
    const row = el("div", "prow"), nm = el("span", "tn");
    nm.append(el("b", null, r.symbol), el("small", null, r.name));
    row.append(avatarEl(r), nm, el("span", "pa", r.amount)); body.append(row);
  }
  if (pf.err) { const e = el("p", "tnote", pf.err); e.style.color = "var(--err)"; body.append(e); const b = el("button", "retry", "Retry"); b.type = "button"; b.onclick = refreshPortfolio; body.append(b); }
  if (pf.note) body.append(el("p", "tnote", pf.note));
}

/* ---------- launch page: create a token with the SDK atomic launch (config + pool + first buy) ---------- */
function lmsg(text, cls = "", link = null) {
  const m = $("lStatus"); m.className = `status ${cls}`; m.replaceChildren(document.createTextNode(text));
  if (link) { const a = el("a", null, link.text); a.href = link.href; a.target = "_blank"; a.rel = "noopener noreferrer"; m.append(document.createTextNode(" "), a); }
}
const LAUNCH_GAS_RESERVE = parseEther("0.003"); // ETH kept for gas
function showLaunchResult(token, hash) {
  const t = $("lrToken"), x = $("lrTx"); t.replaceChildren(); x.replaceChildren();
  const a = el("a", null, token); a.href = explorer(`token/${token}`); a.target = "_blank"; a.rel = "noopener noreferrer"; a.style.wordBreak = "break-all";
  const cp = el("button", "maxbtn lresult-copy", "Copy"); cp.type = "button";
  cp.onclick = async () => { try { await navigator.clipboard.writeText(token); cp.textContent = "Copied"; } catch { cp.textContent = "Copy failed"; } setTimeout(() => { cp.textContent = "Copy"; }, 1500); };
  t.append(a, cp);
  const tx = el("a", null, "View transaction"); tx.href = explorer(`tx/${hash}`); tx.target = "_blank"; tx.rel = "noopener noreferrer"; x.append(tx);
  $("lResult").hidden = false;
}
let launching = false;
async function createToken() {
  if (!account) return connectWallet();
  if (walletChain !== CHAIN_ID) return switchChain();
  if (launching) return;
  let form;
  try { form = parseLaunchForm({ name: $("lName").value, symbol: $("lSym").value, supply: $("lSupply").value, firstBuy: $("lBuy").value }); }
  catch (e) { return lmsg(e.message, "er"); }
  launching = true; $("lCreate").disabled = true; $("lResult").hidden = true;
  const txLink = (hash) => ({ href: explorer(`tx/${hash}`), text: "View transaction" });
  const run = async (label, send) => { // send a transaction, wait for the receipt, stop on a revert
    const hash = await send();
    lmsg(`${label} pending...`, "", txLink(hash));
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180000 });
    if (receipt.status !== "success") { lmsg(`${label} failed: the transaction reverted.`, "er", txLink(hash)); const e = new Error("reverted"); e.reported = true; throw e; }
    return { receipt, hash };
  };
  try {
    lmsg("Checking your balances...");
    const [ethBal, wethBal] = await Promise.all([pub.getBalance({ address: account }), pub.readContract({ address: WETH_ADDRESS, abi: erc20Abi, functionName: "balanceOf", args: [account] })]);
    const missing = form.firstBuyWei > wethBal ? form.firstBuyWei - wethBal : 0n; // the first buy is paid in WETH
    if (ethBal < missing + LAUNCH_GAS_RESERVE) throw new Error(`Not enough ETH. You need about ${fmt(formatEther(missing + LAUNCH_GAS_RESERVE))} ETH for the first buy and gas, and you have ${fmt(formatEther(ethBal))} ETH.`);
    if (missing > 0n) {
      lmsg(`Confirm wrapping ${fmt(formatEther(missing))} ETH into WETH in your wallet...`);
      await run("Wrapping", () => wallet.writeContract({ account, chain, address: WETH_ADDRESS, abi: WETH_ABI, functionName: "deposit", value: missing }));
    }
    for (let attempt = 0; attempt < 3; attempt++) { // the SDK simulates the launch on the chain; one WETH approval may come first
      lmsg(attempt ? "Checking the launch again..." : "Simulating the launch on GIWA Sepolia...");
      const plan = await planLaunch(pub, { creator: account, ...form }), tx = plan.transaction;
      const send = () => wallet.sendTransaction({ account, chain, to: tx.to, data: tx.data, value: tx.value ?? 0n });
      if (plan.status === "APPROVAL_REQUIRED") { lmsg("Confirm the WETH approval in your wallet..."); await run("Approval", send); continue; }
      if (plan.status !== "READY") throw new Error(`The launch planner returned an unexpected status: ${plan.status}`);
      lmsg("Confirm the launch in your wallet...");
      const { receipt, hash } = await run("Launch", send);
      const created = tokenFromReceipt(receipt);
      showLaunchResult(created.token, hash);
      lmsg("Token created.", "ok", txLink(hash));
      refreshAll();
      return;
    }
    throw new Error("The approval did not go through. Please try again.");
  } catch (e) {
    console.error("Token creation failed:", e);
    if (!e.reported) lmsg(`Token creation failed: ${errText(e).slice(0, 400)}`, "er");
  } finally { launching = false; $("lCreate").disabled = false; updateWalletUi(); }
}
$("lCreate").onclick = createToken;

/* ---------- start ---------- */
for (const s of SIDES) buildPicker(s);
syncChips(); updateWalletUi(); fit($("amt")); route(); loadTops(); renderPortfolio(); runQuote();
bindWalletEvents(); restoreWallet();

/* ---------- percent buttons and settings ---------- */
for (const b of $("pcts").children) b.onclick = () => {
  const t = tokenOf("From"); let v = balances.From;
  if (!t || v == null) return;
  v = (v * BigInt(b.dataset.p)) / 100n;
  $("amt").value = t.native ? formatEther(v) : formatUnits(v, t.decimals);
  fit($("amt")); schedule();
};
$("gear").onclick = () => { const p = $("settings"); p.hidden = !p.hidden; $("gear").setAttribute("aria-expanded", String(!p.hidden)); };
const load = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const save = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const applyNight = () => document.documentElement.classList.toggle("night", $("night").checked);
$("night").checked = load("night") === "1"; applyNight();
$("night").onchange = () => { save("night", $("night").checked ? "1" : "0"); applyNight(); };
$("sound").checked = load("sound") !== "0";
$("sound").onchange = () => save("sound", $("sound").checked ? "1" : "0");
function blub() { // short quiet "bubble" after a successful swap
  if (!$("sound").checked) return;
  try {
    const a = new AudioContext(), o = a.createOscillator(), g = a.createGain(), t = a.currentTime;
    o.frequency.setValueAtTime(300, t); o.frequency.exponentialRampToValueAtTime(800, t + 0.15);
    g.gain.setValueAtTime(0.08, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
    o.connect(g).connect(a.destination); o.start(); o.stop(t + 0.2); o.onended = () => a.close();
  } catch (e) { console.error(e); }
}
