export const CONFIG = Object.freeze({
  chainId: 56,
  rpc: "https://bsc-dataseed.binance.org",
  gavel: "0x44feac45693df2dacd7027964bb251bbf409dcc7",
  usdt: "0x55d398326f99059fF775485246999027B3197955",
  demo: false,
  oracle: "atlas",
  maxLtvBps: 6500,
  maintenanceLtvBps: 8000,
  liquidationBonusBps: 800,
  gracePeriod: 86400,
  tokens: [
    {
      sym: "ANTB",
      name: "Anthropic",
      feed: "1169",
      addr: "0x38dd26788cf2d901e3abf04efe3007d459d0fc53",
      decimals: 18,
    },
    {
      sym: "NVDAB",
      name: "NVIDIA",
      feed: "1005",
      addr: "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436",
      decimals: 18,
    },
  ],
});
