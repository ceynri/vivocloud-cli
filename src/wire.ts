import { createCipheriv, createDecipheriv, publicEncrypt, constants, randomInt } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { Fault, parseJson, type Row } from './core.js';

// The public web client's note envelope (see NOTICE). This is transport
// encoding, unrelated to private/password protected notes.
const publicKey = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvDIrvLpx++MEO5xeVy6y
UJrYi5zKLdq9MNNvbLGvLgF7YL9VI9gPWPJR2t5vIKVGhL83s/8Mp7/ZQ80TnNzD
haXfAkSOm6nplmar1HFuZryJ5CrY+aW45sLJP764h7i/CEMOj2CpxKgnGAxS8IMu
r90F2ffhkRLrSCJxolrSS2jFYi3B7NfX/DiOsh5refr6UFiO2emogzmuG2eyCal0
P5gmgLZCXLmxeg9SIT+VG2r2wwFHQjittJZFVlDB4505SltBGzNv3aYI4V6JKALv
VryxIgWS7KWAiBwxEOJVbEZgseyT44kCSop9wuDWPqxEjRFENROH5zEpp2x8i0sE
qQIDAQAB
-----END PUBLIC KEY-----`;
function randomBlock(): Buffer {
  const alphabet = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  return Buffer.from(Array.from({ length: 16 }, () => alphabet[randomInt(alphabet.length)]!));
}

export class NoteEnvelope {
  #key = randomBlock();
  #iv = randomBlock();

  encode(data: Row): string {
    const wrapped = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_PADDING }, this.#key);
    const tag = Buffer.from('com.android.notes');
    const header = Buffer.alloc(36 + tag.length + wrapped.length);
    header.writeUInt16BE(header.length, 0);
    header.writeUInt16BE(32, 10);
    header.writeUInt16BE(203, 12);
    header.writeUInt16BE(1, 14);
    header[16] = 0x41;
    header[17] = tag.length;
    tag.copy(header, 18);
    this.#iv.copy(header, 18 + tag.length);
    header.writeUInt16BE(wrapped.length, 34 + tag.length);
    wrapped.copy(header, 36 + tag.length);
    header.writeUInt32BE(crc32(header.subarray(10)), 6);
    const cipher = createCipheriv('aes-128-cbc', this.#key, this.#iv);
    return Buffer.concat([header, cipher.update(JSON.stringify(data)), cipher.final()]).toString('base64url');
  }

  decode(encoded: string): unknown {
    try {
      if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) throw new Error();
      const bytes = Buffer.from(encoded, 'base64url');
      const size = bytes.readUInt16BE(0);
      const keyOffset = 34 + bytes.readUInt8(17);
      if (
        bytes.readUInt16BE(12) !== 203 ||
        size !== keyOffset + 2 + bytes.readUInt16BE(keyOffset) ||
        size >= bytes.length ||
        bytes.readBigUInt64BE(2) !== BigInt(crc32(bytes.subarray(10, size)))
      ) {
        throw new Error();
      }
      const cipher = createDecipheriv('aes-128-cbc', this.#key, this.#iv);
      const raw = Buffer.concat([cipher.update(bytes.subarray(size)), cipher.final()]);
      return parseJson(new TextDecoder('utf-8', { fatal: true }).decode(raw), '原子笔记');
    } catch {
      throw new Fault('PROTOCOL', '原子笔记响应校验或解码失败。');
    }
  }
}
