/**
 * relay 自身的基础设施端点：这些路径不是用户流量，任何按 Host 分流的逻辑都必须放行。
 *
 * ## 为什么需要单独一个模块
 *
 * `/health` 会被 Docker 的 `HEALTHCHECK` 以 `http://localhost:3000/health` 调用，
 * 此时 Host 是 loopback、不带认证 Cookie。若按隧道逻辑处理，它会被重定向到登录页
 * （302），而 healthcheck 命令判定 `!r.ok` 即失败——容器会被标记为不健康。
 *
 * 这个端点必须在**每一个**按 Host 分流的中间件里豁免，因此清单只在这里定义一次，
 * 避免两处各写一份而漂移（这正是本文件诞生的原因：security 与 tunnel 曾各自处理，
 * 结果 tunnel 漏了豁免）。
 */

/** 永不按 Host/认证分流的路径。 */
export const INFRASTRUCTURE_PATHS: ReadonlySet<string> = new Set(["/health", "/metrics"]);

/**
 * 判断是否为基础设施路径。
 *
 * @param pathname - 请求路径。
 * @returns 是否应无条件放行。
 */
export function isInfrastructurePath(pathname: string): boolean {
	return INFRASTRUCTURE_PATHS.has(pathname);
}
