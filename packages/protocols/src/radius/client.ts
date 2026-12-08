/**
 * A minimal RADIUS client: PAP Access-Requests with a Message-Authenticator,
 * responses verified against the request. For tests and for checking a
 * listener by hand; not used by Syntra itself.
 */
import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import {
  Attr,
  RadiusCode,
  decodePacket,
  encodeRequest,
  encryptUserPassword,
  verifyResponse,
  type RadiusAttribute,
  type RadiusPacket,
} from './packet.js';

export interface RadiusClientRequest {
  userName?: string;
  password?: string;
  state?: Buffer;
  attributes?: RadiusAttribute[];
  code?: number;
  /** Leave the Message-Authenticator out, to test that it is required. */
  withoutMessageAuthenticator?: boolean;
  /** Reuse an identifier and authenticator, to send a retransmission. */
  identifier?: number;
  authenticator?: Buffer;
}

export interface RadiusClientResponse {
  packet: RadiusPacket;
  /** The response's authenticators verified with the client's secret. */
  verified: boolean;
  identifier: number;
  authenticator: Buffer;
}

export class RadiusTestClient {
  private readonly socket: dgram.Socket;
  private readonly secret: Buffer;
  private nextId = 0;

  constructor(
    private readonly host: string,
    private readonly port: number,
    secret: string | Buffer,
  ) {
    this.socket = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    this.secret = Buffer.isBuffer(secret) ? secret : Buffer.from(secret, 'utf8');
  }

  /** The request as bytes, without sending it. */
  build(request: RadiusClientRequest): { packet: Buffer; identifier: number; authenticator: Buffer } {
    const identifier = request.identifier ?? (this.nextId++ & 0xff);
    const authenticator = request.authenticator ?? randomBytes(16);
    const attributes: RadiusAttribute[] = [];
    if (request.userName !== undefined) attributes.push({ type: Attr.userName, value: Buffer.from(request.userName, 'utf8') });
    if (request.password !== undefined) {
      attributes.push({ type: Attr.userPassword, value: encryptUserPassword(Buffer.from(request.password, 'utf8'), this.secret, authenticator) });
    }
    if (request.state) attributes.push({ type: Attr.state, value: request.state });
    attributes.push(...(request.attributes ?? []));
    const { packet } = encodeRequest(request.code ?? RadiusCode.accessRequest, identifier, attributes, this.secret, {
      authenticator,
      messageAuthenticator: !request.withoutMessageAuthenticator,
    });
    return { packet, identifier, authenticator };
  }

  /** Sends raw bytes and waits for one answer, or null after `timeoutMs`. */
  async sendRaw(packet: Buffer, timeoutMs = 2000): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.socket.off('message', onMessage);
        resolve(null);
      }, timeoutMs);
      const onMessage = (msg: Buffer) => {
        clearTimeout(timer);
        this.socket.off('message', onMessage);
        resolve(msg);
      };
      this.socket.on('message', onMessage);
      this.socket.send(packet, this.port, this.host);
    });
  }

  /** Sends a request and waits for its answer, or null when none comes. */
  async send(request: RadiusClientRequest, timeoutMs = 2000): Promise<RadiusClientResponse | null> {
    const built = this.build(request);
    const raw = await this.sendRaw(built.packet, timeoutMs);
    if (!raw) return null;
    const packet = decodePacket(raw);
    return {
      packet,
      verified: packet.identifier === built.identifier && verifyResponse(packet, built.authenticator, this.secret),
      identifier: built.identifier,
      authenticator: built.authenticator,
    };
  }

  close(): void {
    this.socket.close();
  }
}
