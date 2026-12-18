export interface CookieCloudConfig {
	server: string;
	uuid: string;
	password: string;
}

export interface CookieCloudCookie {
	name: string;
	value: string;
	domain?: string;
	path?: string;
}

interface CookieCloudRequestOptions {
	url: string;
	method: "GET" | "POST";
	headers?: Record<string, string>;
	body?: string;
	throw?: boolean;
}

interface CookieCloudResponse {
	status?: number;
	text?: string;
	json?: unknown;
}

type CookieCloudRequester = (options: CookieCloudRequestOptions) => Promise<CookieCloudResponse>;

interface SubtleCryptoLike {
	importKey(
		format: string,
		keyData: Uint8Array,
		algorithm: { name: string },
		extractable: boolean,
		keyUsages: string[]
	): Promise<unknown>;
	decrypt(
		algorithm: { name: string; iv: Uint8Array },
		key: unknown,
		data: Uint8Array
	): Promise<ArrayBuffer>;
}

function utf8Encode(input: string): Uint8Array {
	if (typeof TextEncoder !== "undefined") {
		return new TextEncoder().encode(input);
	}
	const out: number[] = [];
	for (let i = 0; i < input.length; i++) {
		let code = input.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
			const next = input.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
				i++;
			}
		}
		if (code < 0x80) {
			out.push(code);
		} else if (code < 0x800) {
			out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
		} else if (code < 0x10000) {
			out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
		} else {
			out.push(
				0xf0 | (code >> 18),
				0x80 | ((code >> 12) & 0x3f),
				0x80 | ((code >> 6) & 0x3f),
				0x80 | (code & 0x3f)
			);
		}
	}
	return new Uint8Array(out);
}

function utf8Decode(bytes: Uint8Array): string {
	if (typeof TextDecoder !== "undefined") {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	}
	let result = "";
	let i = 0;
	while (i < bytes.length) {
		const b0 = bytes[i++];
		if (b0 < 0x80) {
			result += String.fromCharCode(b0);
		} else if (b0 >= 0xc0 && b0 < 0xe0 && i < bytes.length) {
			const b1 = bytes[i++];
			result += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
		} else if (b0 >= 0xe0 && b0 < 0xf0 && i + 1 < bytes.length) {
			const b1 = bytes[i++];
			const b2 = bytes[i++];
			result += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
		} else if (b0 >= 0xf0 && b0 < 0xf8 && i + 2 < bytes.length) {
			const b1 = bytes[i++];
			const b2 = bytes[i++];
			const b3 = bytes[i++];
			let cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
			cp -= 0x10000;
			result += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
		} else {
			throw new Error("解密结果不是有效的 UTF-8 文本");
		}
	}
	return result;
}

function add32(a: number, b: number): number {
	return (a + b) | 0;
}

function rol32(x: number, n: number): number {
	return ((x << n) | (x >>> (32 - n))) | 0;
}

function cmn(q: number, a: number, b: number, x: number, s: number, t: number): number {
	return add32(rol32(add32(add32(a, q), add32(x, t)), s), b);
}

function ff(a: number, b: number, c: number, d: number, x: number, s: number, t: number): number {
	return cmn((b & c) | (~b & d), a, b, x, s, t);
}

function gg(a: number, b: number, c: number, d: number, x: number, s: number, t: number): number {
	return cmn((b & d) | (c & ~d), a, b, x, s, t);
}

function hh(a: number, b: number, c: number, d: number, x: number, s: number, t: number): number {
	return cmn(b ^ c ^ d, a, b, x, s, t);
}

function ii(a: number, b: number, c: number, d: number, x: number, s: number, t: number): number {
	return cmn(c ^ (b | ~d), a, b, x, s, t);
}

function md5Cycle(x: number[], k: number[]): void {
	let a = x[0];
	let b = x[1];
	let c = x[2];
	let d = x[3];

	a = ff(a, b, c, d, k[0], 7, -680876936);
	d = ff(d, a, b, c, k[1], 12, -389564586);
	c = ff(c, d, a, b, k[2], 17, 606105819);
	b = ff(b, c, d, a, k[3], 22, -1044525330);
	a = ff(a, b, c, d, k[4], 7, -176418897);
	d = ff(d, a, b, c, k[5], 12, 1200080426);
	c = ff(c, d, a, b, k[6], 17, -1473231341);
	b = ff(b, c, d, a, k[7], 22, -45705983);
	a = ff(a, b, c, d, k[8], 7, 1770035416);
	d = ff(d, a, b, c, k[9], 12, -1958414417);
	c = ff(c, d, a, b, k[10], 17, -42063);
	b = ff(b, c, d, a, k[11], 22, -1990404162);
	a = ff(a, b, c, d, k[12], 7, 1804603682);
	d = ff(d, a, b, c, k[13], 12, -40341101);
	c = ff(c, d, a, b, k[14], 17, -1502002290);
	b = ff(b, c, d, a, k[15], 22, 1236535329);

	a = gg(a, b, c, d, k[1], 5, -165796510);
	d = gg(d, a, b, c, k[6], 9, -1069501632);
	c = gg(c, d, a, b, k[11], 14, 643717713);
	b = gg(b, c, d, a, k[0], 20, -373897302);
	a = gg(a, b, c, d, k[5], 5, -701558691);
	d = gg(d, a, b, c, k[10], 9, 38016083);
	c = gg(c, d, a, b, k[15], 14, -660478335);
	b = gg(b, c, d, a, k[4], 20, -405537848);
	a = gg(a, b, c, d, k[9], 5, 568446438);
	d = gg(d, a, b, c, k[14], 9, -1019803690);
	c = gg(c, d, a, b, k[3], 14, -187363961);
	b = gg(b, c, d, a, k[8], 20, 1163531501);
	a = gg(a, b, c, d, k[13], 5, -1444681467);
	d = gg(d, a, b, c, k[2], 9, -51403784);
	c = gg(c, d, a, b, k[7], 14, 1735328473);
	b = gg(b, c, d, a, k[12], 20, -1926607734);

	a = hh(a, b, c, d, k[5], 4, -378558);
	d = hh(d, a, b, c, k[8], 11, -2022574463);
	c = hh(c, d, a, b, k[11], 16, 1839030562);
	b = hh(b, c, d, a, k[14], 23, -35309556);
	a = hh(a, b, c, d, k[1], 4, -1530992060);
	d = hh(d, a, b, c, k[4], 11, 1272893353);
	c = hh(c, d, a, b, k[7], 16, -155497632);
	b = hh(b, c, d, a, k[10], 23, -1094730640);
	a = hh(a, b, c, d, k[13], 4, 681279174);
	d = hh(d, a, b, c, k[0], 11, -358537222);
	c = hh(c, d, a, b, k[3], 16, -722521979);
	b = hh(b, c, d, a, k[6], 23, 76029189);
	a = hh(a, b, c, d, k[9], 4, -640364487);
	d = hh(d, a, b, c, k[12], 11, -421815835);
	c = hh(c, d, a, b, k[15], 16, 530742520);
	b = hh(b, c, d, a, k[2], 23, -995338651);

	a = ii(a, b, c, d, k[0], 6, -198630844);
	d = ii(d, a, b, c, k[7], 10, 1126891415);
	c = ii(c, d, a, b, k[14], 15, -1416354905);
	b = ii(b, c, d, a, k[5], 21, -57434055);
	a = ii(a, b, c, d, k[12], 6, 1700485571);
	d = ii(d, a, b, c, k[3], 10, -1894986606);
	c = ii(c, d, a, b, k[10], 15, -1051523);
	b = ii(b, c, d, a, k[1], 21, -2054922799);
	a = ii(a, b, c, d, k[8], 6, 1873313359);
	d = ii(d, a, b, c, k[15], 10, -30611744);
	c = ii(c, d, a, b, k[6], 15, -1560198380);
	b = ii(b, c, d, a, k[13], 21, 1309151649);
	a = ii(a, b, c, d, k[4], 6, -145523070);
	d = ii(d, a, b, c, k[11], 10, -1120210379);
	c = ii(c, d, a, b, k[2], 15, 718787259);
	b = ii(b, c, d, a, k[9], 21, -343485551);

	x[0] = add32(a, x[0]);
	x[1] = add32(b, x[1]);
	x[2] = add32(c, x[2]);
	x[3] = add32(d, x[3]);
}

function md5Bytes(input: string): number[] {
	const bytes = utf8Encode(input);
	const bitLen = bytes.length * 8;
	const paddedLen = (((bytes.length + 8) >> 6) + 1) << 6;
	const buffer = new Uint8Array(paddedLen);
	buffer.set(bytes);
	buffer[bytes.length] = 0x80;
	const view = new DataView(buffer.buffer);
	view.setUint32(paddedLen - 8, bitLen >>> 0, true);
	view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000), true);

	const state = [1732584193, -271733879, -1732584194, 271733878];
	const block = new Array<number>(16);
	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) {
			block[i] = view.getInt32(offset + i * 4, true);
		}
		md5Cycle(state, block);
	}
	return state;
}

export function md5Hex(input: string): string {
	const words = md5Bytes(input);
	let hex = "";
	for (const word of words) {
		for (let i = 0; i < 4; i++) {
			const byte = (word >>> (i * 8)) & 0xff;
			hex += byte.toString(16).padStart(2, "0");
		}
	}
	return hex;
}

function base64Decode(input: string): Uint8Array {
	const cleaned = input.replace(/\s+/g, "");
	if (!cleaned) {
		throw new Error("CookieCloud 密文为空");
	}
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	const reversed: Record<string, number> = {};
	for (let i = 0; i < alphabet.length; i++) {
		reversed[alphabet[i]] = i;
	}
	const out: number[] = [];
	let buffer = 0;
	let bits = 0;
	for (let i = 0; i < cleaned.length; i++) {
		const ch = cleaned[i];
		if (ch === "=") {
			break;
		}
		const val = reversed[ch];
		if (val === undefined) {
			throw new Error("CookieCloud 返回的密文不是有效的 Base64 数据");
		}
		buffer = (buffer << 6) | val;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out.push((buffer >> bits) & 0xff);
		}
	}
	return new Uint8Array(out);
}

function stripPkcs7Padding(bytes: Uint8Array): Uint8Array {
	if (bytes.length === 0) {
		return bytes;
	}
	const pad = bytes[bytes.length - 1];
	if (pad < 1 || pad > 16 || pad > bytes.length) {
		return bytes;
	}
	for (let i = bytes.length - pad; i < bytes.length; i++) {
		if (bytes[i] !== pad) {
			return bytes;
		}
	}
	return bytes.slice(0, bytes.length - pad);
}

function getSubtleCrypto(): SubtleCryptoLike {
	const candidate = (globalThis as unknown as { crypto?: { subtle?: SubtleCryptoLike } }).crypto;
	if (!candidate || !candidate.subtle) {
		throw new Error("当前环境不支持 WebCrypto，无法解密 CookieCloud 数据");
	}
	return candidate.subtle;
}

export async function decryptCookieCloudPayload(
	encrypted: string,
	uuid: string,
	password: string
): Promise<unknown> {
	if (typeof encrypted !== "string" || !encrypted.trim()) {
		throw new Error("CookieCloud 密文为空");
	}
	const keyHex = md5Hex(uuid + "-" + password).slice(0, 16);
	const keyBytes = utf8Encode(keyHex);
	const iv = utf8Encode("0000000000000000");
	const ciphertext = base64Decode(encrypted);
	if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
		throw new Error("CookieCloud 密文长度无效，解密失败");
	}

	const subtle = getSubtleCrypto();
	let decrypted: ArrayBuffer;
	try {
		const key = await subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
		decrypted = await subtle.decrypt({ name: "AES-CBC", iv }, key, ciphertext);
	} catch {
		throw new Error("CookieCloud 数据解密失败，请检查 UUID 和密码是否正确");
	}

	const plainBytes = stripPkcs7Padding(new Uint8Array(decrypted));
	let text: string;
	try {
		text = utf8Decode(plainBytes);
	} catch {
		throw new Error("CookieCloud 解密结果不是有效的 UTF-8 文本");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("CookieCloud 解密结果不是有效的 JSON 数据");
	}
	if (parsed === null || typeof parsed !== "object") {
		throw new Error("CookieCloud 解密结果不是有效的对象");
	}
	return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractCookiesFromRoot(root: unknown): CookieCloudCookie[] {
	if (root === null || typeof root !== "object") {
		throw new Error("CookieCloud 解密结果不是有效的对象");
	}
	if (Array.isArray(root)) {
		return [];
	}
	const obj = root as Record<string, unknown>;
	let cookieData: unknown;
	if (isRecord(obj.cookie_data)) {
		cookieData = obj.cookie_data;
	} else if (!("cookie_data" in obj)) {
		cookieData = obj;
	} else {
		return [];
	}
	if (!isRecord(cookieData)) {
		return [];
	}

	const result: CookieCloudCookie[] = [];
	for (const domainKey of Object.keys(cookieData)) {
		const list = (cookieData as Record<string, unknown>)[domainKey];
		if (!Array.isArray(list)) {
			continue;
		}
		for (const item of list) {
			if (!isRecord(item)) {
				continue;
			}
			const name = item.name;
			const value = item.value;
			if (typeof name !== "string" || name.length === 0) {
				continue;
			}
			if (typeof value !== "string" || value.length === 0) {
				continue;
			}
			const cookie: CookieCloudCookie = { name, value };
			if (typeof item.domain === "string") {
				cookie.domain = item.domain;
			}
			if (typeof item.path === "string") {
				cookie.path = item.path;
			}
			result.push(cookie);
		}
	}
	return result;
}

function extractEncryptedString(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed || undefined;
	}
	if (isRecord(value) && typeof value.encrypted === "string") {
		const trimmed = value.encrypted.trim();
		return trimmed || undefined;
	}
	return undefined;
}

function resolvePayload(response: CookieCloudResponse): string {
	let payload = extractEncryptedString(response.json);
	if (payload) {
		return payload;
	}
	const rawText = typeof response.text === "string" ? response.text.trim() : "";
	if (!rawText) {
		return "";
	}
	try {
		const parsed: unknown = JSON.parse(rawText);
		const fromJson = extractEncryptedString(parsed);
		if (fromJson) {
			return fromJson;
		}
	} catch {
		// Not JSON: treat the trimmed text as raw base64 payload.
	}
	return rawText;
}

export async function fetchCookieCloudCookies(
	config: CookieCloudConfig,
	request: CookieCloudRequester
): Promise<CookieCloudCookie[]> {
	const server = typeof config.server === "string" ? config.server.trim().replace(/\/+$/, "") : "";
	const uuid = typeof config.uuid === "string" ? config.uuid.trim() : "";
	const password = typeof config.password === "string" ? config.password : "";
	if (!server) {
		throw new Error("CookieCloud 服务器地址为空");
	}
	if (!uuid) {
		throw new Error("CookieCloud UUID 为空");
	}

	const response = await request({
		url: `${server}/get/${uuid}`,
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: "{}",
		throw: false,
	});

	if (typeof response.status === "number" && response.status >= 400) {
		throw new Error(`CookieCloud 请求失败（HTTP ${response.status}），请检查服务器地址和 UUID`);
	}

	const payload = resolvePayload(response);
	if (!payload) {
		throw new Error("CookieCloud 服务器未返回加密数据，请检查服务器地址和 UUID");
	}

	const decrypted = await decryptCookieCloudPayload(payload, uuid, password);
	return extractCookiesFromRoot(decrypted);
}
