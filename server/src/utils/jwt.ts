import {
    SignJWT,
    jwtVerify,
    type JWTPayload,
    type JWSHeaderParameters,
    type KeyLike
} from 'jose'

/** token 有效期：与 cookie 的 7 天（hono-middleware.ts setJWTCookie）保持一致 */
const JWT_TTL = '7d'

export interface JWTPayloadSpec {
    iss?: string
    sub?: string
    aud?: string | string[]
    jti?: string
    nbf?: number
    exp?: number
    iat?: number
}

export interface JWTUtils {
    sign: (payload: any) => Promise<string>;
    verify: (jwt?: string) => Promise<any | false>;
}

export function createJWT(secret: string | Uint8Array | KeyLike): JWTUtils {
    if (!secret) throw new Error("Secret can't be empty");

    const key = typeof secret === 'string' ? new TextEncoder().encode(secret) : secret;
    const alg = 'HS256';

    return {
        sign: async (payload: any) => {
            const jwt = new SignJWT(payload)
                .setProtectedHeader({ alg })
                .setIssuedAt()
                // 和 cookie 的 7 天（hono-middleware.ts 的 setJWTCookie）对齐。
                // 不加这一行，token 本身永久有效 —— cookie 过期只是浏览器不再发它，
                // 把 token 抄走（日志 / 截图 / XSS / Authorization: Bearer）就能长期复用。
                .setExpirationTime(JWT_TTL);

            return jwt.sign(key);
        },
        verify: async (jwt?: string): Promise<any | false> => {
            if (!jwt) return false;

            try {
                const data = (await jwtVerify(jwt, key)).payload;
                // 没有 exp 的 token 一概不收：加过期时间之前签出去的存量 token 里没有 exp，
                // jose 只校验"存在的"声明，缺 exp 不会报错 ⇒ 得手动挡，否则老 token 依旧永久可用。
                // 代价：升级后手上还拿着旧 token 的人（含作者）要重登一次。
                if (!data.exp) return false;
                return data;
            } catch (_) {
                return false;
            }
        }
    };
}

export default createJWT;
