// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: blue; icon-glyph: map-marker-alt;

/**
 * 中南大学（CSU）智慧学工自动定位打卡 - iOS Scriptable 单文件脚本
 *
 * 使用说明：
 * 1. 直接在 Scriptable 里点右下角 ▶ 运行：立即执行一次打卡（无延迟，弹窗显示结果）。
 * 2. 配合 iOS「快捷指令 → 自动化」每天定时静默运行：
 *    建议新建 3 个「特定时间」自动化，全部设为「立即运行（关闭运行前询问）」，
 *    动作选「Scriptable → 运行脚本 → 选择本脚本」：
 *      - 每天 21:00（1/3 概率随机等 0~50 秒后打卡）
 *      - 每天 21:04（若今日未打，1/2 概率随机等 0~50 秒后打卡）
 *      - 每天 21:08（若今日仍未打，100% 随机等 0~50 秒后兜底打卡）
 *    这样既不会被 iOS 锁屏杀后台，打卡时间又随机分布在 21:00~21:09，还自带失败补打。
 */

const CONFIG = {
  // 中南大学统一身份认证账号：仅在本机填写，不要提交真实学号/密码到仓库
  USERNAME: "YOUR_STUDENT_ID",
  PASSWORD: "YOUR_PASSWORD",

  // 已预先校验通过的规定打卡点（如以后更换宿舍/地址会自动重新定位）
  DEFAULT_DKDZ: "你申报的租房地址",
  DEFAULT_JD: null,
  DEFAULT_WD: null,
  // 新版提交协议的定位审计字段；如地址不在长沙，请按实际省市修改
  DEFAULT_DKSF: "湖南省",
  DEFAULT_DKCS: "长沙市",
  DEFAULT_DWLY: "unknown",
  DEFAULT_ACCURACY: -1,

  // 每次打卡在规定点附近随机偏移半径（米），会经学校接口校验 canDk=true 后才提交
  JITTER_METERS: 30,

  // 快捷指令定时触发时的单次最大随机延迟（秒），保持 <= 50 秒防止 iOS 锁屏超时
  MAX_DELAY_SECONDS: 50,

  // 是否启用三时段随机分布（21:00 / 21:04 / 21:08）；若只建 1 个自动化，请改为 false
  MULTI_SLOT_RANDOM: true,

  // 状态文件名（保存在 Scriptable 本地目录）
  STATE_FILENAME: "csu_dk_state.json",
};

// ===================== 常量定义 =====================
const CAS_BASE = "https://ca.csu.edu.cn/authserver";
const ZHX_ORIGIN = "https://zhxg.csu.edu.cn";
const CAS_CALLBACK = `${ZHX_ORIGIN}/fdcwonsun/caslogin_h5.jsp`;
const API_SYS = `${ZHX_ORIGIN}/znzhxgpt/basesys`;
const API_QXJ = `${ZHX_ORIGIN}/znzhxgpt/qxj`;
const APP_CODE = "znzhxgpt";
const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const AES_CHARS = "ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678";
const CASUAL_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const OK_CODE = "200";
const NO_TASK_CODE = "331";
// 2026-12-18 起过期 token 返回 HTTP 200 + code "203"（未登陆）；"2031" 为其他设备登录。
const AUTH_CODES = new Set(["203", "2031", "401", "403"]);
const BUSINESS_CODES = new Set([OK_CODE, NO_TASK_CODE]);

const EARTH_R = 6371000.0;
const DEG_LAT_M = (EARTH_R * Math.PI) / 180.0;
const DEFAULT_BASE = [112.936833, 28.157238];

// ===================== 编解码与随机工具 =====================
function utf8Encode(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return new Uint8Array(bytes);
}

function bytesToBase64(bytes) {
  const table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += table[(n >> 18) & 63];
    out += table[(n >> 12) & 63];
    out += i + 1 < bytes.length ? table[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? table[n & 63] : "=";
  }
  return out;
}

function bytesToHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function pkcs7Pad(bytes, blockSize) {
  const padLen = blockSize - (bytes.length % blockSize);
  const out = new Uint8Array(bytes.length + padLen);
  out.set(bytes);
  out.fill(padLen, bytes.length);
  return out;
}

function randomFrom(chars, len) {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

// ===================== 纯 JS AES-CBC（支持 128/192/256） =====================
const AES_SBOX = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
]);

const AES_RCON = [0x00,0x01,0x02,0x04,0x08,0x10,0x20,0x40,0x80,0x1b,0x36];

function aesKeyExpansion(key) {
  const Nk = key.length / 4;
  const Nr = Nk + 6;
  const w = new Uint8Array(4 * 4 * (Nr + 1));
  w.set(key);
  let i = Nk;
  const temp = new Uint8Array(4);
  while (i < 4 * (Nr + 1)) {
    for (let k = 0; k < 4; k++) temp[k] = w[(i - 1) * 4 + k];
    if (i % Nk === 0) {
      const t0 = temp[0];
      temp[0] = AES_SBOX[temp[1]] ^ AES_RCON[i / Nk];
      temp[1] = AES_SBOX[temp[2]];
      temp[2] = AES_SBOX[temp[3]];
      temp[3] = AES_SBOX[t0];
    } else if (Nk > 6 && i % Nk === 4) {
      for (let k = 0; k < 4; k++) temp[k] = AES_SBOX[temp[k]];
    }
    for (let k = 0; k < 4; k++) {
      w[i * 4 + k] = w[(i - Nk) * 4 + k] ^ temp[k];
    }
    i++;
  }
  return { w, Nr };
}

function xtime(a) {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

function aesEncryptBlock(block, w, Nr) {
  const s = new Uint8Array(block);
  for (let i = 0; i < 16; i++) s[i] ^= w[i];

  for (let round = 1; round <= Nr; round++) {
    // SubBytes
    for (let i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];
    // ShiftRows (column-major layout: index = 4*col + row)
    let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t;
    t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    // MixColumns
    if (round < Nr) {
      for (let c = 0; c < 4; c++) {
        const idx = c * 4;
        const a0 = s[idx], a1 = s[idx + 1], a2 = s[idx + 2], a3 = s[idx + 3];
        const xor = a0 ^ a1 ^ a2 ^ a3;
        s[idx]     ^= xor ^ xtime(a0 ^ a1);
        s[idx + 1] ^= xor ^ xtime(a1 ^ a2);
        s[idx + 2] ^= xor ^ xtime(a2 ^ a3);
        s[idx + 3] ^= xor ^ xtime(a3 ^ a0);
      }
    }
    // AddRoundKey
    const off = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= w[off + i];
  }
  return s;
}

function aesCbcEncrypt(plainBytes, keyBytes, ivBytes) {
  if (![16, 24, 32].includes(keyBytes.length)) {
    throw new Error(`pwdEncryptSalt 长度异常：${keyBytes.length}`);
  }
  const padded = pkcs7Pad(plainBytes, 16);
  const { w, Nr } = aesKeyExpansion(keyBytes);
  const out = new Uint8Array(padded.length);
  let prev = ivBytes;
  const block = new Uint8Array(16);
  for (let off = 0; off < padded.length; off += 16) {
    for (let i = 0; i < 16; i++) block[i] = padded[off + i] ^ prev[i];
    const enc = aesEncryptBlock(block, w, Nr);
    out.set(enc, off);
    prev = enc;
  }
  return out;
}

function encryptCasPassword(password, salt, fixedPrefix = null, fixedIv = null) {
  const prefix = fixedPrefix !== null ? fixedPrefix : randomFrom(AES_CHARS, 64);
  const ivStr = fixedIv !== null ? fixedIv : randomFrom(AES_CHARS, 16);
  const plainBytes = utf8Encode(prefix + password);
  const keyBytes = utf8Encode(salt);
  const ivBytes = utf8Encode(ivStr);
  return bytesToBase64(aesCbcEncrypt(plainBytes, keyBytes, ivBytes));
}

// ===================== 纯 JS DES-ECB =====================
const DES_IP = [
  58,50,42,34,26,18,10,2, 60,52,44,36,28,20,12,4,
  62,54,46,38,30,22,14,6, 64,56,48,40,32,24,16,8,
  57,49,41,33,25,17,9,1,  59,51,43,35,27,19,11,3,
  61,53,45,37,29,21,13,5, 63,55,47,39,31,23,15,7,
];
const DES_FP = [
  40,8,48,16,56,24,64,32, 39,7,47,15,55,23,63,31,
  38,6,46,14,54,22,62,30, 37,5,45,13,53,21,61,29,
  36,4,44,12,52,20,60,28, 35,3,43,11,51,19,59,27,
  34,2,42,10,50,18,58,26, 33,1,41,9,49,17,57,25,
];
const DES_E = [
  32,1,2,3,4,5,     4,5,6,7,8,9,
  8,9,10,11,12,13,  12,13,14,15,16,17,
  16,17,18,19,20,21,20,21,22,23,24,25,
  24,25,26,27,28,29,28,29,30,31,32,1,
];
const DES_P = [
  16,7,20,21,29,12,28,17, 1,15,23,26,5,18,31,10,
  2,8,24,14,32,27,3,9,    19,13,30,6,22,11,4,25,
];
const DES_PC1 = [
  57,49,41,33,25,17,9,  1,58,50,42,34,26,18,
  10,2,59,51,43,35,27,  19,11,3,60,52,44,36,
  63,55,47,39,31,23,15, 7,62,54,46,38,30,22,
  14,6,61,53,45,37,29,  21,13,5,28,20,12,4,
];
const DES_PC2 = [
  14,17,11,24,1,5,   3,28,15,6,21,10,
  23,19,12,4,26,8,   16,7,27,20,13,2,
  41,52,31,37,47,55, 30,40,51,45,33,48,
  44,49,39,56,34,53, 46,42,50,36,29,32,
];
const DES_SHIFTS = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
const DES_S = [
  [14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7, 0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8,
   4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0, 15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
  [15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10, 3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5,
   0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15, 13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
  [10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8, 13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1,
   13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7, 1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
  [7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15, 13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9,
   10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4, 3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14],
  [2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9, 14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6,
   4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14, 11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
  [12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11, 10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8,
   9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6, 4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
  [4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1, 13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6,
   1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2, 6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
  [13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7, 1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2,
   7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8, 2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11],
];

function bytesToBits(bytes) {
  const bits = new Uint8Array(bytes.length * 8);
  for (let i = 0; i < bytes.length; i++) {
    for (let b = 0; b < 8; b++) {
      bits[i * 8 + b] = (bytes[i] >> (7 - b)) & 1;
    }
  }
  return bits;
}

function bitsToBytes(bits) {
  const bytes = new Uint8Array(bits.length / 8);
  for (let i = 0; i < bytes.length; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
    bytes[i] = v;
  }
  return bytes;
}

function permuteBits(bits, table) {
  const out = new Uint8Array(table.length);
  for (let i = 0; i < table.length; i++) out[i] = bits[table[i] - 1];
  return out;
}

function leftShift(bits, shift) {
  const out = new Uint8Array(bits.length);
  for (let i = 0; i < bits.length; i++) out[i] = bits[(i + shift) % bits.length];
  return out;
}

function desSubkeys(key8) {
  const keyBits = bytesToBits(key8);
  const cd = permuteBits(keyBits, DES_PC1);
  let c = cd.slice(0, 28);
  let d = cd.slice(28, 56);
  const subkeys = [];
  for (let r = 0; r < 16; r++) {
    c = leftShift(c, DES_SHIFTS[r]);
    d = leftShift(d, DES_SHIFTS[r]);
    const joined = new Uint8Array(56);
    joined.set(c, 0);
    joined.set(d, 28);
    subkeys.push(permuteBits(joined, DES_PC2));
  }
  return subkeys;
}

function desEncryptBlock(block8, subkeys) {
  const bits = permuteBits(bytesToBits(block8), DES_IP);
  let L = bits.slice(0, 32);
  let R = bits.slice(32, 64);

  for (let r = 0; r < 16; r++) {
    const exp = permuteBits(R, DES_E);
    const k = subkeys[r];
    for (let i = 0; i < 48; i++) exp[i] ^= k[i];

    const sOut = new Uint8Array(32);
    for (let box = 0; box < 8; box++) {
      const off = box * 6;
      const row = (exp[off] << 1) | exp[off + 5];
      const col = (exp[off + 1] << 3) | (exp[off + 2] << 2) | (exp[off + 3] << 1) | exp[off + 4];
      const val = DES_S[box][row * 16 + col];
      const dst = box * 4;
      sOut[dst]     = (val >> 3) & 1;
      sOut[dst + 1] = (val >> 2) & 1;
      sOut[dst + 2] = (val >> 1) & 1;
      sOut[dst + 3] = val & 1;
    }
    const f = permuteBits(sOut, DES_P);
    const nextR = new Uint8Array(32);
    for (let i = 0; i < 32; i++) nextR[i] = L[i] ^ f[i];
    L = R;
    R = nextR;
  }

  const preFinal = new Uint8Array(64);
  preFinal.set(R, 0);
  preFinal.set(L, 32);
  return bitsToBytes(permuteBits(preFinal, DES_FP));
}

function desEncryptHex(payload, keyStr) {
  const bodyBytes = utf8Encode(JSON.stringify(payload));
  const keyBytes = utf8Encode(keyStr).slice(0, 8);
  const subkeys = desSubkeys(keyBytes);
  const padded = pkcs7Pad(bodyBytes, 8);
  const out = new Uint8Array(padded.length);
  for (let off = 0; off < padded.length; off += 8) {
    out.set(desEncryptBlock(padded.slice(off, off + 8), subkeys), off);
  }
  return bytesToHex(out);
}

// ===================== 地理坐标计算与三点交会 =====================
function degLonM(lat) {
  return DEG_LAT_M * Math.cos((lat * Math.PI) / 180.0);
}

function shiftCoord(point, east, north) {
  return [point[0] + east / degLonM(point[1]), point[1] + north / DEG_LAT_M];
}

function scatterCoord(point, radiusM) {
  if (radiusM <= 0) return point;
  const d = radiusM * Math.sqrt(Math.random());
  const bearing = Math.random() * 2 * Math.PI;
  return shiftCoord(point, d * Math.sin(bearing), d * Math.cos(bearing));
}

function geoDistance(a, b) {
  const lat1 = (a[1] * Math.PI) / 180.0;
  const lat2 = (b[1] * Math.PI) / 180.0;
  const h =
    Math.sin((lat2 - lat1) / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(((b[0] - a[0]) * Math.PI) / 360.0) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1.0, Math.sqrt(h)));
}

function toEcef(pt) {
  const lat = (pt[1] * Math.PI) / 180.0;
  const lon = (pt[0] * Math.PI) / 180.0;
  return [
    EARTH_R * Math.cos(lat) * Math.cos(lon),
    EARTH_R * Math.cos(lat) * Math.sin(lon),
    EARTH_R * Math.sin(lat),
  ];
}

function fromEcef(v) {
  const [x, y, z] = v;
  return [(Math.atan2(y, x) * 180) / Math.PI, (Math.atan2(z, Math.hypot(x, y)) * 180) / Math.PI];
}

function solveTrilateration(points, dists) {
  const p = points.map(toEcef);
  const chord = dists.map((d) => 2 * EARTH_R * Math.sin(d / (2 * EARTH_R)));
  const normSq = (v) => v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

  const rows = [];
  for (const i of [1, 2]) {
    const n = [2 * (p[i][0] - p[0][0]), 2 * (p[i][1] - p[0][1]), 2 * (p[i][2] - p[0][2])];
    const rhs = normSq(p[i]) - normSq(p[0]) + chord[0] ** 2 - chord[i] ** 2;
    rows.push([n, rhs]);
  }
  const [[n1, k1], [n2, k2]] = rows;
  const n1n2 = dot(n1, n2);
  const det = normSq(n1) * normSq(n2) - n1n2 ** 2;
  if (det <= 1e-6 * normSq(n1) * normSq(n2)) {
    throw new Error("三个探点重合，无法测定坐标");
  }
  const along = [
    n1[1] * n2[2] - n1[2] * n2[1],
    n1[2] * n2[0] - n1[0] * n2[2],
    n1[0] * n2[1] - n1[1] * n2[0],
  ];
  const a = (k1 * normSq(n2) - k2 * n1n2) / det;
  const b = (k2 * normSq(n1) - k1 * n1n2) / det;
  const anchor = [a * n1[0] + b * n2[0], a * n1[1] + b * n2[1], a * n1[2] + b * n2[2]];

  const qa = normSq(along);
  const qb = 2 * dot(anchor, along);
  const qc = normSq(anchor) - EARTH_R * EARTH_R;
  const disc = qb * qb - 4 * qa * qc;
  const roots =
    disc <= 0
      ? [-qb / (2 * qa)]
      : [(-qb + Math.sqrt(disc)) / (2 * qa), (-qb - Math.sqrt(disc)) / (2 * qa)];

  let best = null;
  let bestErr = Infinity;
  for (const t of roots) {
    const cand = fromEcef([
      anchor[0] + t * along[0],
      anchor[1] + t * along[1],
      anchor[2] + t * along[2],
    ]);
    const err = Math.max(...points.map((pt, idx) => Math.abs(geoDistance(cand, pt) - dists[idx])));
    if (err < bestErr) {
      bestErr = err;
      best = cand;
    }
  }
  return best;
}

// ===================== HTML 解析工具 =====================
function extractInputValue(html, fieldId) {
  const tags = html.match(/<input\b[^>]*>/gi) || [];
  const idRe = new RegExp(`\\bid\\s*=\\s*(?:"${fieldId}"|'${fieldId}'|${fieldId}(?=[\\s/>]))`, "i");
  for (const tag of tags) {
    if (idRe.test(tag)) {
      const m = tag.match(/\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (m) return m[1] !== undefined ? m[1] : m[2];
    }
  }
  return null;
}

function extractErrorTip(html) {
  const m = html.match(/id\s*=\s*["']showErrorTip["'][^>]*>([\s\S]*?)<\//i);
  if (!m) return null;
  const text = m[1].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return text || null;
}

function checkIpFrozen(html) {
  const text = String(html || "");
  if (text.includes("IP冻结") || text.includes("已被冻结")) {
    throw new Error("学校统一身份认证已冻结当前 IP，请稍后再试");
  }
}

function isCasHost(url) {
  return String(url || "").startsWith("https://ca.csu.edu.cn/");
}

function sleep(seconds) {
  if (seconds <= 0) return Promise.resolve();
  if (typeof Script !== "undefined" && typeof Timer !== "undefined") {
    return new Promise((resolve) => {
      const t = new Timer();
      t.timeInterval = Math.round(seconds * 1000);
      t.repeats = false;
      t.schedule(resolve);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, Math.round(seconds * 1000)));
}

// ===================== 网络适配层（兼容 Scriptable 与 Node 测试） =====================
function createHttpTransport() {
  if (typeof Script !== "undefined" && typeof Request !== "undefined") {
    // iOS Scriptable 原生 Request（NSURLSession 自动管理 Cookie 与 302 跳转）
    return async function scriptableFetch(url, options = {}) {
      const req = new Request(url);
      req.method = options.method || "GET";
      req.headers = Object.assign({ "User-Agent": UA }, options.headers || {});
      req.timeoutInterval = options.timeout || 20;
      if (options.body !== undefined && options.body !== null) {
        req.body = options.body;
      }
      const text = await req.loadString();
      const resp = req.response || {};
      return {
        status: resp.statusCode || 200,
        url: resp.url || url,
        text,
      };
    };
  }
  // Node.js 测试环境简易 CookieJar 适配（仅用于电脑端校验脚本）
  const jar = new Map();
  const getCookieHeader = (u) => {
    const host = new URL(u).hostname;
    const pairs = [];
    for (const [k, c] of jar.entries()) {
      if (host === c.domain || host.endsWith("." + c.domain)) {
        pairs.push(`${c.name}=${c.value}`);
      }
    }
    return pairs.join("; ");
  };
  const saveSetCookies = (u, headers) => {
    const rawList = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    const host = new URL(u).hostname;
    for (const line of rawList) {
      const parts = line.split(";").map((s) => s.trim());
      const eq = parts[0].indexOf("=");
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq);
      const value = parts[0].slice(eq + 1);
      let domain = host;
      for (const attr of parts.slice(1)) {
        if (attr.toLowerCase().startsWith("domain=")) {
          domain = attr.slice(7).replace(/^\./, "");
        }
      }
      jar.set(`${domain}:${name}`, { domain, name, value });
    }
  };
  return async function nodeFetch(url, options = {}) {
    let curUrl = url;
    let method = options.method || "GET";
    let body = options.body;
    let headers = Object.assign({ "User-Agent": UA }, options.headers || {});
    for (let hops = 0; hops < 10; hops++) {
      const reqHeaders = Object.assign({}, headers);
      const ck = getCookieHeader(curUrl);
      if (ck) reqHeaders["Cookie"] = ck;
      const res = await fetch(curUrl, {
        method,
        headers: reqHeaders,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        redirect: "manual",
      });
      saveSetCookies(curUrl, res.headers);
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        curUrl = new URL(res.headers.get("location"), curUrl).toString();
        method = "GET";
        body = undefined;
        headers = { "User-Agent": UA };
        continue;
      }
      return { status: res.status, url: curUrl, text: await res.text() };
    }
    throw new Error("重定向次数过多");
  };
}

// ===================== 智慧学工客户端 =====================
class ZhxgClient {
  constructor(http, state) {
    this.http = http;
    this.casual = state.casual || randomFrom(CASUAL_CHARS, 16);
    this.token = state.token || "";
  }

  async casLogin(username, password) {
    const loginUrl = `${CAS_BASE}/login?service=${encodeURIComponent(CAS_CALLBACK)}`;
    const first = await this.http(loginUrl, { method: "GET" });
    checkIpFrozen(first.text);
    if (!isCasHost(first.url)) {
      return first.text;
    }

    const execution = extractInputValue(first.text, "execution");
    const salt = extractInputValue(first.text, "pwdEncryptSalt");
    if (!execution || !salt) {
      throw new Error("未找到 CAS 登录表单（页面结构可能已变更）");
    }
    if (!password) {
      throw new Error("登录态已失效，且脚本未配置密码");
    }

    const formPairs = [
      ["username", username],
      ["password", encryptCasPassword(password, salt)],
      ["captcha", ""],
      ["execution", execution],
      ["_eventId", "submit"],
      ["cllt", "userNameLogin"],
      ["dllt", "generalLogin"],
      ["lt", ""],
      ["rememberMe", "true"],
    ];
    const formBody = formPairs
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");

    const posted = await this.http(loginUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody,
    });
    checkIpFrozen(posted.text);

    const tip = extractErrorTip(posted.text);
    if (tip) {
      throw new Error(`CAS 登录失败：${tip}`);
    }
    if (isCasHost(posted.url)) {
      throw new Error("CAS 登录未完成（可能需要验证码，请先用手机浏览器登录一次 ca.csu.edu.cn）");
    }
    return posted.text;
  }

  async login(username, password) {
    this.token = "";
    this.casual = randomFrom(CASUAL_CHARS, 16);
    const html = await this.casLogin(username, password);
    const uidM = html.match(/var\s+uid\s*=\s*['"]([^'"]*)['"]/);
    const lzcM = html.match(/var\s+lzc\s*=\s*['"]([^'"]*)['"]/);
    if (!uidM) {
      throw new Error("CAS 回调页未返回 uid");
    }
    const enc2 = (s) => encodeURIComponent(encodeURIComponent(s || ""));
    const res = await this.http(`${API_SYS}/rbac-yh/login-other`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        deviceType: "4",
      },
      body: JSON.stringify({
        tyrzpt: "1",
        channeld: "1",
        yhzh: enc2(uidM[1]),
        lzc: enc2(lzcM ? lzcM[1] : ""),
        caasual: this.casual,
      }),
    });
    let data = {};
    try {
      data = JSON.parse(res.text);
    } catch (_) {}
    const token = data && data.data && data.data.token;
    if (!token) {
      throw new Error(`换取业务 token 失败：${res.text.slice(0, 160)}`);
    }
    this.token = token;
    return token;
  }

  async postQxj(path, payload) {
    const res = await this.http(`${API_QXJ}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        deviceType: "4",
        Authorization: this.token || "",
        token: this.token || "",
        AppCode: APP_CODE,
      },
      body: desEncryptHex(payload, this.casual),
    });
    try {
      return JSON.parse(res.text);
    } catch (_) {
      return { code: `HTTP ${res.status}`, message: res.text.slice(0, 160), data: null };
    }
  }

  dkStatus(dklb = "PA") {
    return this.postQxj("/qxj-padkglxx/queryKqDkbc", { paramsData: { dklb } });
  }

  checkLocation(jd, wd, dklb = "PA") {
    return this.postQxj("/qxj-padkglxx/jcqqwzsjsfndk", { paramsData: { jd, wd, dklb } });
  }

  submitDk(jd, wd, dkbc, dkdz = "", opts = {}) {
    // 2026-12 新版协议：附带上一次 queryKqDkbc 返回的 dkNonce、按服务器时间
    // 换算的定位时间 dwsj，以及定位精度/来源、省市等审计字段。
    const payload = {
      jd,
      wd,
      dkbc,
      dkdz,
      dksf: opts.dksf || "",
      dkcs: opts.dkcs || "",
      dkNonce: opts.dkNonce || "",
      accuracy: opts.accuracy != null ? opts.accuracy : -1,
      dwsj: opts.dwsj || 0,
      dwly: opts.dwly || "unknown",
      wxCode: opts.wxCode || "",
    };
    if (opts.sfwcdk != null) payload.sfwcdk = opts.sfwcdk;
    return this.postQxj("/qxj-padkglxx/xspadk", payload);
  }
}

// ===================== 状态存储（Scriptable 本地文件） =====================
function createStateStore() {
  if (typeof FileManager !== "undefined") {
    const fm = FileManager.local();
    const path = fm.joinPath(fm.documentsDirectory(), CONFIG.STATE_FILENAME);
    return {
      load() {
        if (!fm.fileExists(path)) return {};
        try {
          return JSON.parse(fm.readString(path)) || {};
        } catch (_) {
          return {};
        }
      },
      save(obj) {
        fm.writeString(path, JSON.stringify(obj, null, 2));
      },
    };
  }
  let mem = {};
  return {
    load() {
      return Object.assign({}, mem);
    },
    save(obj) {
      mem = Object.assign({}, obj);
    },
  };
}

function getBeijingNow() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  return new Date(utcMs + 8 * 3600000);
}

function formatDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// 兼容 0/1、字符串 "0"/"1" 与布尔值形式的标记字段
function isFlagSet(v) {
  return v === 1 || v === "1" || v === true;
}

// ===================== 核心打卡流程 =====================
async function locateBuilding(client, dklb) {
  let basePt = DEFAULT_BASE;
  let radius = 3000.0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const pts = [];
    const dists = [];
    for (const bearing of [0, 120, 240]) {
      const rad = (bearing * Math.PI) / 180.0;
      const pt = shiftCoord(basePt, radius * Math.sin(rad), radius * Math.cos(rad));
      const resp = await client.checkLocation(pt[0], pt[1], dklb);
      const data = String(resp.code) === OK_CODE ? resp.data : null;
      if (!data || data.pcMi == null) throw new Error("学校接口未返回定位距离");
      pts.push(pt);
      dists.push(Number(data.pcMi));
    }
    const guess = solveTrilateration(pts, dists);
    const verified = (await client.checkLocation(guess[0], guess[1], dklb)).data || {};
    if (verified.pcMi != null && Number(verified.pcMi) <= 50.0) {
      return { coord: guess, loc: verified };
    }
    basePt = guess;
    radius = Math.max(3000.0, 0.05 * Math.min(...dists));
  }
  throw new Error("未能测定打卡位置，请稍后重试");
}

async function queryStatusSmart(client, dklb, state) {
  let resp = await client.dkStatus(dklb);
  let code = String(resp.code || "");
  if (AUTH_CODES.has(code)) return { resp, dklb };
  const data = resp.data || {};
  const lx = String(data.lx || "");
  if (lx) state.lx = lx;
  const expected = lx ? (lx === "2" ? "LX" : "PA") : dklb;
  if (expected !== dklb) {
    resp = await client.dkStatus(expected);
    return { resp, dklb: expected };
  }
  if (!BUSINESS_CODES.has(code)) {
    const alt = dklb === "PA" ? "LX" : "PA";
    const fb = await client.dkStatus(alt);
    const fbCode = String(fb.code || "");
    if (BUSINESS_CODES.has(fbCode) || AUTH_CODES.has(fbCode)) {
      return { resp: fb, dklb: alt };
    }
  }
  return { resp, dklb };
}

async function runCheckin({ statusOnly = false } = {}) {
  const store = createStateStore();
  const state = store.load();
  if (state.jd == null && CONFIG.DEFAULT_JD != null) {
    state.jd = CONFIG.DEFAULT_JD;
    state.wd = CONFIG.DEFAULT_WD;
    state.dkdz = CONFIG.DEFAULT_DKDZ;
  }

  const http = createHttpTransport();
  const client = new ZhxgClient(http, state);
  let dklb = String(state.lx || "") === "2" ? "LX" : "PA";

  if (!client.token) {
    await client.login(CONFIG.USERNAME, CONFIG.PASSWORD);
    state.token = client.token;
    state.casual = client.casual;
  }

  let resp = {};
  let code = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await queryStatusSmart(client, dklb, state);
    resp = res.resp;
    dklb = res.dklb;
    code = String(resp.code || "");
    if (BUSINESS_CODES.has(code)) break;
    // 隔天 token/casual 失效时接口会返回 HTTP 200 + code "203"（未登陆），旧版还有 400/401/403，强制重登换新 token
    if (attempt === 1) break;
    console.log(`[CSU打卡] 缓存登录态失效（code=${code || resp.status || "empty"}），正在重新登录...`);
    await client.login(CONFIG.USERNAME, CONFIG.PASSWORD);
    state.token = client.token;
    state.casual = client.casual;
  }

  const todayStr = formatDate(getBeijingNow());
  if (code === NO_TASK_CODE) {
    state.lastDoneDate = todayStr;
    store.save(state);
    return { ok: true, status: "no_task", title: "中南打卡：今日无需打卡", body: state.dkdz || "" };
  }
  if (code !== OK_CODE) {
    state.token = "";
    store.save(state);
    return { ok: false, status: "failed", title: "中南打卡失败", body: `接口异常：${JSON.stringify(resp).slice(0, 140)}` };
  }

  const data = resp.data || {};
  const windowStr = String(data.dksjfw || state.dksjfw || "");
  if (windowStr) state.dksjfw = windowStr;
  if (data.lx != null && String(data.lx) !== "") state.lx = String(data.lx);
  state.token = client.token;
  state.casual = client.casual;

  if (isFlagSet(data.sfydk)) {
    state.lastDoneDate = todayStr;
    store.save(state);
    return {
      ok: true,
      status: "skipped",
      title: "中南打卡：今日已打卡",
      body: `时间：${data.dksj || "—"} | 地点：${state.dkdz || "—"} | 时段：${windowStr}`,
    };
  }

  if (!data.kdk) {
    const reason = String(data.bkyy || "未知原因");
    store.save(state);
    return {
      ok: false,
      status: "waiting",
      title: "中南打卡：当前不可打卡",
      body: `${reason} | 学校时段：${windowStr}`,
    };
  }

  if (statusOnly) {
    store.save(state);
    return {
      ok: true,
      status: "ready",
      title: "中南打卡：处于可打卡时段",
      body: `尚未打卡 | 地点：${state.dkdz || "—"} | 时段：${windowStr}`,
    };
  }

  // 校验坐标（优先使用已缓存坐标，不通过时自动三点交会重测）
  let coord = state.jd != null && state.wd != null ? [Number(state.jd), Number(state.wd)] : null;
  let loc = null;
  if (coord) {
    const r = await client.checkLocation(coord[0], coord[1], dklb);
    if (String(r.code) === OK_CODE && r.data && r.data.canDk) {
      loc = r.data;
    } else {
      coord = null;
    }
  }
  if (!coord) {
    const located = await locateBuilding(client, dklb);
    coord = located.coord;
    loc = located.loc;
  }

  const dkdz = String((loc && loc.yxMc) || state.dkdz || CONFIG.DEFAULT_DKDZ || "");
  state.jd = coord[0];
  state.wd = coord[1];
  state.dkdz = dkdz;

  // 在允许范围内随机微调 <= 30m
  let target = coord;
  if (CONFIG.JITTER_METERS > 0) {
    for (let i = 0; i < 2; i++) {
      const candidate = scatterCoord(coord, CONFIG.JITTER_METERS);
      try {
        const judged = await client.checkLocation(candidate[0], candidate[1], dklb);
        if (String(judged.code) === OK_CODE && judged.data && judged.data.canDk) {
          target = candidate;
          break;
        }
      } catch (_) {}
    }
  }

  // 打卡前重新查询状态，拿最新的 dkNonce / fwqsj（每次 queryKqDkbc 都会轮换 nonce）
  const locatedAt = Date.now();
  let ticketResp = await client.dkStatus(dklb);
  if (AUTH_CODES.has(String(ticketResp.code || ""))) {
    await client.login(CONFIG.USERNAME, CONFIG.PASSWORD);
    state.token = client.token;
    state.casual = client.casual;
    ticketResp = await client.dkStatus(dklb);
  }
  const ticketData = ticketResp && String(ticketResp.code) === OK_CODE ? ticketResp.data || {} : null;
  if (!ticketData) {
    store.save(state);
    return {
      ok: false,
      status: "failed",
      title: "中南打卡提交失败",
      body: `获取打卡票据失败：${(ticketResp && ticketResp.message) || "未知错误"}`,
    };
  }
  if (isFlagSet(ticketData.sfydk)) {
    state.lastDoneDate = todayStr;
    store.save(state);
    return {
      ok: true,
      status: "skipped",
      title: "中南打卡：今日已打卡",
      body: `时间：${ticketData.dksj || "—"} | 地点：${state.dkdz || "—"}`,
    };
  }
  if (!ticketData.dkNonce) {
    store.save(state);
    return {
      ok: false,
      status: "failed",
      title: "中南打卡提交失败",
      body: "学校状态接口未返回 dkNonce（接口可能再次变化）",
    };
  }
  const fetchedAt = Date.now();
  const fwqsj = Number(ticketData.fwqsj || 0);
  const serverOffset = fwqsj > 0 ? fwqsj - fetchedAt : 0;
  const dwsj = Math.round(locatedAt + serverOffset);
  const submitRes = await client.submitDk(
    target[0],
    target[1],
    ticketData.dkbc || data.dkbc || "",
    dkdz,
    {
      dkNonce: ticketData.dkNonce,
      dksf: state.dksf || CONFIG.DEFAULT_DKSF || "湖南省",
      dkcs: state.dkcs || CONFIG.DEFAULT_DKCS || "长沙市",
      accuracy: state.accuracy != null ? Number(state.accuracy) : CONFIG.DEFAULT_ACCURACY,
      dwsj,
      dwly: state.dwly || CONFIG.DEFAULT_DWLY || "unknown",
      wxCode: "",
    }
  );
  if (String(submitRes.code || "") !== OK_CODE) {
    store.save(state);
    return {
      ok: false,
      status: "failed",
      title: "中南打卡提交失败",
      body: `${submitRes.message || JSON.stringify(submitRes).slice(0, 140)}`,
    };
  }

  // 复核是否已入库
  let dksj = "";
  let confirmed = false;
  for (const waitS of [0, 2, 5]) {
    if (waitS > 0) await sleep(waitS);
    try {
      const chk = await client.dkStatus(dklb);
      if (String(chk.code) === OK_CODE && chk.data && isFlagSet(chk.data.sfydk)) {
        confirmed = true;
        dksj = chk.data.dksj || "";
        break;
      }
    } catch (_) {}
  }

  if (confirmed) {
    state.lastDoneDate = todayStr;
    store.save(state);
    return {
      ok: true,
      status: "success",
      title: "中南打卡成功",
      body: `时间：${dksj || "已确认"} | 地点：${dkdz}`,
    };
  }

  store.save(state);
  return {
    ok: false,
    status: "failed",
    title: "中南打卡状态未确认",
    body: "接口已返回成功，但复核未查到记录，请稍后手动打开脚本确认。",
  };
}

// ===================== 通知与主入口 =====================
async function notify(title, body) {
  if (typeof Script !== "undefined" && typeof Notification !== "undefined") {
    try {
      const n = new Notification();
      n.title = title;
      n.body = body;
      n.sound = "default";
      await n.schedule();
    } catch (e) {
      console.log("通知发送跳过：" + (e && e.message ? e.message : e));
    }
  }
}

async function scriptableMain() {
  const inApp = typeof config !== "undefined" && config.runsInApp;
  const store = createStateStore();
  const state = store.load();
  const bjNow = getBeijingNow();
  const todayStr = formatDate(bjNow);

  console.log(`[CSU打卡] 启动 inApp=${inApp} 北京时间=${bjNow.toISOString()}`);

  // 快捷指令定时自动运行时：已打卡直接静默退出；三时段随机分布 + 随机延迟
  if (!inApp) {
    if (state.lastDoneDate === todayStr) {
      console.log("[CSU打卡] 今日已记录完成，静默跳过");
      Script.complete();
      return;
    }
    if (CONFIG.MULTI_SLOT_RANDOM && bjNow.getHours() === 21) {
      const min = bjNow.getMinutes();
      if (min <= 2 && Math.random() >= 1 / 3) {
        console.log("[CSU打卡] 21:00 档随机延后至后续时段");
        Script.complete();
        return;
      }
      if (min >= 3 && min <= 6 && Math.random() >= 1 / 2) {
        console.log("[CSU打卡] 21:04 档随机延后至兜底时段");
        Script.complete();
        return;
      }
    }
    if (CONFIG.MAX_DELAY_SECONDS > 0) {
      const delay = Math.floor(Math.random() * (CONFIG.MAX_DELAY_SECONDS + 1));
      console.log(`[CSU打卡] 随机等待 ${delay} 秒...`);
      await sleep(delay);
    }
  }

  let result;
  try {
    result = await runCheckin({ statusOnly: false });
  } catch (err) {
    result = {
      ok: false,
      status: "error",
      title: "中南打卡异常",
      body: String(err && err.message ? err.message : err),
    };
  }

  console.log(`[CSU打卡] 结果：${result.title} | ${result.body}`);

  // 发送手机通知（首次在 App 内手动测试时也会触发 iOS 通知权限弹窗，请点“允许”）
  await notify(result.title, result.body);

  if (inApp && typeof Alert !== "undefined") {
    const alert = new Alert();
    alert.title = result.title;
    alert.message = result.body;
    alert.addAction("好的");
    await alert.presentAlert();
  }

  if (typeof Script !== "undefined") {
    Script.complete();
  }
}

// 顶层 await 确保 Scriptable 完整等待网络请求、通知和弹窗结束
try {
  await scriptableMain();
} catch (err) {
  const msg = String(err && err.stack ? err.stack : err);
  console.error(msg);
  if (typeof Alert !== "undefined") {
    const a = new Alert();
    a.title = "脚本运行出错";
    a.message = msg;
    a.addAction("好的");
    await a.presentAlert();
  }
  if (typeof Script !== "undefined") {
    Script.complete();
  }
}
