// floop drop: wallet connections. The wallet signs, this page never sees a key.
// Wallet libraries are loaded only when the user picks that wallet.
import algosdk from "algosdk";

export const WALLETS = [
  { id: "pera", name: "Pera" },
  { id: "defly", name: "Defly" },
  { id: "lute", name: "Lute" },
];

let active = null; // {id, address, addresses, sign(groups) -> Uint8Array[], disconnect()}

async function wcWallet(id, net) {
  const lib = id === "pera" ? (await import("@perawallet/connect")).PeraWalletConnect : (await import("@blockshake/defly-connect")).DeflyWalletConnect;
  const w = new lib({ chainId: net.chainId, shouldShowSignTxnToast: true });
  return {
    connect: async (silent) => {
      let acc = await w.reconnectSession().catch(() => []);
      if (!acc.length && !silent) acc = await w.connect();
      return acc;
    },
    sign: async (groups, address) => w.signTransaction(groups.map((g) => g.map((txn) => ({ txn, signers: [address] })))),
    disconnect: () => w.disconnect().catch(() => {}),
    onDisconnect: (fn) => { try { w.connector && w.connector.on("disconnect", fn); } catch (e) { /* ignore */ } },
  };
}

async function luteWallet(net) {
  const Lute = (await import("lute-connect")).default;
  const w = new Lute("floop drop");
  return {
    connect: async (silent) => (silent ? [] : w.connect(net.genesisID)),
    sign: async (groups) => {
      const flat = groups.flat().map((txn) => ({ txn: btoa(String.fromCharCode(...algosdk.encodeUnsignedTransaction(txn))) }));
      return (await w.signTxns(flat)).filter(Boolean);
    },
    disconnect: () => {},
    onDisconnect: () => {},
  };
}

// Local test only: a page opened on localhost may provide a stand-in wallet (used by test/e2e.mjs). Never active on a real domain.
const devWallet = () => (typeof location !== "undefined" && location.hostname === "localhost" && globalThis.__devWallet) || null;
if (devWallet()) WALLETS.push({ id: "dev", name: "Test wallet" });

export async function connectWallet(id, net, { silent = false, onDisconnect } = {}) {
  const dev = id === "dev" ? devWallet() : null;
  if (id === "dev" && !dev) return null;
  const w = dev ? { connect: async () => [dev.address], sign: async (groups) => dev.sign(groups.map((g) => g.map((t) => algosdk.encodeUnsignedSimulateTransaction(t)))), disconnect: () => {}, onDisconnect: () => {} }
    : id === "lute" ? await luteWallet(net) : await wcWallet(id, net);
  const addresses = await w.connect(silent);
  if (!addresses || !addresses.length) return null;
  if (onDisconnect) w.onDisconnect(onDisconnect);
  active = { id, net: net.key, address: addresses[0], addresses, sign: (groups) => w.sign(groups, active.address), disconnect: async () => { await w.disconnect(); active = null; } };
  try { localStorage.setItem("floop-drop-wallet", JSON.stringify({ id, net: net.key })); } catch (e) { /* private mode */ }
  return active;
}

export const wallet = () => active;
export async function disconnectWallet() { if (active) await active.disconnect(); active = null; try { localStorage.removeItem("floop-drop-wallet"); } catch (e) { /* ignore */ } }
export function lastWallet() { try { return JSON.parse(localStorage.getItem("floop-drop-wallet") || "null"); } catch (e) { return null; } }
