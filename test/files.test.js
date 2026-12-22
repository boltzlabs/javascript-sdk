import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { packPath, unpackTo } from '../src/files.js';

async function scratch() {
	return mkdtemp(path.join(tmpdir(), 'bzfiles-'));
}

test('a directory survives a pack/unpack round trip', async () => {
	const src = await scratch();
	await mkdir(path.join(src, 'app'), { recursive: true });
	await writeFile(path.join(src, 'app', 'index.js'), 'hello');
	await writeFile(path.join(src, 'app', 'nested.txt'), 'world');

	const tar = await packPath(path.join(src, 'app'));
	const dest = await scratch();
	await unpackTo(tar, dest);

	// Named relative to the parent, so it lands as <dest>/app — scp semantics.
	assert.equal(await readFile(path.join(dest, 'app', 'index.js'), 'utf8'), 'hello');
	assert.equal(await readFile(path.join(dest, 'app', 'nested.txt'), 'utf8'), 'world');
});

test('an entry that climbs out of the destination is refused', async () => {
	// Hand-built: the packer would never emit this, but a sandbox can.
	const BLOCK = 512;
	const head = Buffer.alloc(BLOCK);
	const name = '../escaped.txt';
	head.write(name, 0, 100, 'utf8');
	head.write('0000644\0', 100, 8, 'ascii');
	head.write('00000000005\0', 124, 12, 'ascii');
	head.write('        ', 148, 8, 'ascii');
	head.write('0', 156, 1, 'ascii');
	head.write('ustar\0', 257, 6, 'ascii');
	let sum = 0;
	for (const b of head) sum += b;
	Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(head, 148);

	const body = Buffer.alloc(BLOCK);
	body.write('pwned');
	const tar = Buffer.concat([head, body, Buffer.alloc(BLOCK * 2)]);

	const dest = await scratch();
	await assert.rejects(() => unpackTo(tar, path.join(dest, 'sub')), /outside/);
	assert.ok(!existsSync(path.join(dest, 'escaped.txt')), 'wrote above the destination');
});

/** One tar entry, the way Linux tar writes it. */
function entry(name, body, type = '0') {
	const data = Buffer.from(body);
	const head = Buffer.alloc(512);
	head.write(name, 0, 100, 'utf8');
	head.write('0000644\0', 100, 8, 'ascii');
	head.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
	head.write(type, 156, 1, 'ascii');
	head.write('ustar  \0', 257, 8, 'ascii');
	return Buffer.concat([head, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

test('a download that was cut off is refused and writes nothing', async () => {
	const files = Buffer.concat([
		entry('a.txt', 'hello'),
		entry('zeros.bin', Buffer.alloc(2048)),
		entry('b.txt', 'world')
	]);
	const whole = Buffer.concat([files, Buffer.alloc(1024)]);
	const dest = path.join(await scratch(), 'out');
	for (let cut = 0; cut < whole.length; cut += 64) {
		await assert.rejects(() => unpackTo(whole.subarray(0, cut), dest), /cut off/, `${cut} bytes`);
	}
	assert.ok(!existsSync(dest));

	// tar itself fills its last record with more zeros.
	await unpackTo(Buffer.concat([whole, Buffer.alloc(8192)]), dest);
	assert.equal(await readFile(path.join(dest, 'b.txt'), 'utf8'), 'world');
});

test('paths over 100 characters keep their names', async () => {
	const dir = 'app/' + 'long'.repeat(25);
	const pax = ` path=${dir}/two.txt\n`;
	const length = pax.length + String(pax.length + 3).length;
	const tar = Buffer.concat([
		entry('././@LongLink', `${dir}/one.txt\0`, 'L'),
		entry(`${dir}/one.txt`.slice(0, 100), '1'),
		entry('PaxHeaders/two.txt', `${length}${pax}`, 'x'),
		entry(`${dir}/two.txt`.slice(0, 100), '2'),
		Buffer.alloc(1024)
	]);
	const dest = await scratch();
	await unpackTo(tar, dest);
	assert.equal(await readFile(path.join(dest, dir, 'one.txt'), 'utf8'), '1');
	assert.equal(await readFile(path.join(dest, dir, 'two.txt'), 'utf8'), '2');
});
