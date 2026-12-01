import { describe, expect, test } from "bun:test";
import { keccak256, toHex } from "viem";
import { EthStorage } from "../src/eth.js";
import {
	copyNode,
	deleteNode,
	EMPTY_BYTES,
	encodeNode,
	findLeaf,
	getRootHash,
	insertLeaf,
	isExtension,
	type MaybeNode,
	toNibblePath,
} from "../src/trie.js";
import { toBytes } from "../src/utils.js";

const p = (...v: number[]) => Uint8Array.from(v);

describe("regressions", () => {
	test("findLeaf: leaf with empty remaining path", () => {
		const node = insertLeaf(undefined, p(), p(1));
		expect(findLeaf(node, p())?.data).toStrictEqual(p(1));
	});

	test("findLeaf: leaf requires exact path", () => {
		const node = insertLeaf(undefined, p(1, 2), p(1));
		expect(findLeaf(node, p(1, 2, 3))).toBeUndefined();
	});

	test("deleteNode: partial match of extension is a no-op", () => {
		// (1,2,3) -> branch { 0: [], 1: [], 2: [] }
		let a: MaybeNode;
		a = insertLeaf(a, p(1, 2, 3, 0), p(1));
		a = insertLeaf(a, p(1, 2, 3, 1), p(2));
		a = insertLeaf(a, p(1, 2, 3, 2), p(3));
		expect(isExtension(a)).toBeTrue();
		// (1,2,0) diverges inside the extension, nothing should be deleted
		expect(deleteNode(a, p(1, 2, 0))).toStrictEqual(a);
		expect(deleteNode(a, p(1, 2, 0, 0))).toStrictEqual(a);
	});

	test("deleteNode: missing key keeps node identity (and hash cache)", () => {
		let a: MaybeNode;
		for (let i = 0; i < 16; i++) a = insertLeaf(a, p(i, 0, 0), p(i + 1));
		a = insertLeaf(a, p(5, 1, 0), p(99));
		getRootHash(a); // populate refs
		expect(deleteNode(a, p(5, 2, 0))).toBe(a);
		expect(deleteNode(a, p(5, 0, 1))).toBe(a);
	});

	test("getRootHash: root is always hashed", () => {
		const node = insertLeaf(undefined, p(1), p(1));
		expect(encodeNode(node).length).toBeLessThan(32);
		expect(getRootHash(node)).toStrictEqual(keccak256(encodeNode(node), "bytes"));
	});

	test("setBytes: all-zero chunk is not stored", () => {
		const slot = toBytes(0, 32);
		const value = new Uint8Array(64);
		value[0] = 1; // chunk #0 nonzero, chunk #1 all zero
		const storage = new EthStorage();
		storage.setBytes(slot, value);
		const { node } = storage;
		const first = keccak256(slot, "bytes");
		const chunk1 = toBytes(BigInt(`0x${Buffer.from(first).toString("hex")}`) + 1n, 32);
		expect(findLeaf(node, toNibblePath(keccak256(first, "bytes")))).toBeDefined();
		expect(findLeaf(node, toNibblePath(keccak256(chunk1, "bytes")))).toBeUndefined();
	});

	test("toBytes: overflow throws instead of truncating", () => {
		expect(() => toBytes("0x1234", 1)).toThrow();
		expect(() => toBytes(256, 1)).toThrow();
		expect(toBytes("0x0000ff", 1)).toStrictEqual(p(255));
		expect(toBytes(0)).toStrictEqual(p());
	});

	test("setBytes: stale data slots are cleared", () => {
		const slot = toBytes(0, 32);
		const storage = new EthStorage();
		storage.setBytes(slot, new Uint8Array(100).fill(1));
		const stale = toNibblePath(keccak256(keccak256(slot, "bytes"), "bytes")); // first data slot
		expect(findLeaf(storage.node, stale)).toBeDefined();
		storage.setBytes(slot, Uint8Array.of(1));
		expect(findLeaf(storage.node, stale)).toBeUndefined();
		storage.setBytes(slot, EMPTY_BYTES);
		expect(storage.node).toBeUndefined();
	});

	test("empty leaves are rejected", () => {
		expect(() => insertLeaf(undefined, p(1), p())).toThrow("empty leaf");
	});

	test("encodeNode: children < 32 bytes are embedded as lists, not bytes", () => {
		// branch { 0: leaf(01), 1: leaf(02) } at the end of the path
		let a: MaybeNode;
		a = insertLeaf(a, p(1, 2, 3, 0), p(1));
		a = insertLeaf(a, p(1, 2, 3, 1), p(2));
		const branch = isExtension(a) ? a.child : undefined;
		// leaf = [0x20, 0x01] = c22001 (was wrapped as bytes: 83c22001)
		expect(toHex(encodeNode(branch))).toBe(`0xd5c22001c22002${"80".repeat(15)}`);
	});

	test("getRootHash: cached refs (inline and hashed) give the same hash", () => {
		// inline branch (< 32 bytes) as the root: hashed anyway, before and after its ref is cached
		let a: MaybeNode;
		a = insertLeaf(a, p(0), p(1));
		a = insertLeaf(a, p(1), p(2));
		const inline = keccak256(encodeNode(a), "bytes");
		expect(getRootHash(a)).toStrictEqual(inline);
		expect(getRootHash(a)).toStrictEqual(inline);
		// hashed branch (>= 32 bytes)
		for (let i = 2; i < 16; i++) a = insertLeaf(a, p(i), p(i + 1));
		const hashed = keccak256(encodeNode(a), "bytes");
		expect(getRootHash(a)).toStrictEqual(hashed);
		expect(getRootHash(a)).toStrictEqual(hashed);
	});

	test("refs are cached on every node type and survive copies", () => {
		let a: MaybeNode;
		a = insertLeaf(a, p(1, 2, 3, 0, 4, 5, 6, 7), p(...Array(40).fill(1))); // hashed leaf
		a = insertLeaf(a, p(1, 2, 3, 1, 4, 5, 6, 7), p(2)); // inline leaf
		const hash = getRootHash(a);
		if (!isExtension(a)) throw new Error("expected extension");
		expect(a.ref).toBeDefined();
		expect(a.child.ref).toBeDefined();
		expect(a.child.children[0]?.ref).toHaveLength(33);
		expect(a.child.children[1]?.ref?.length).toBeLessThan(32);
		const copy = copyNode(a);
		expect(copy.ref).toBe(a.ref);
		expect(getRootHash(copy)).toStrictEqual(hash);
	});
});
