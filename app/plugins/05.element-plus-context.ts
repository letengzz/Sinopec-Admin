/**
 * 让 Element Plus 的「命令式」弹窗共用应用上下文。
 *
 * 背景：`@element-plus/nuxt` 按需自动导入组件，不会执行
 * `app.use(ElementPlus)`，所以 ElMessageBox / ElMessage / ElNotification
 * 的 `_context` 是空的。它们就拿不到 app.vue 里 ElConfigProvider 的
 * 层级基准，也拿不到全局共用的层级计数器 —— 各自从 2000 重新数。
 *
 * 症状：抽屉/弹窗每开关一次层级就涨一级（3001、3002…），
 * 而确认框始终停在 3003 附近。多操作几次后，确认框就被抽屉盖住，
 * 必须关掉抽屉才能点「确定 / 取消」。所有用 ElMessageBox.confirm 的
 * 页面都会踩到，不止工资设置。
 *
 * 这里在 plugin 里把 app 上下文交给这几个命令式 API，让它们和模板里
 * 的组件走同一个计数器；配置（zIndex / locale）也一并继承，
 * 不再出现「同一个页面上弹窗层级忽高忽低」。
 */
import { ElMessage, ElMessageBox, ElNotification } from 'element-plus';

/** Element Plus 把应用上下文挂在命令式 API 的 `_context` 上，类型声明里没有，显式断言。 */
type ImperativeApi = { _context: unknown };

export default defineNuxtPlugin((nuxtApp) => {
  const context = nuxtApp.vueApp._context;
  for (const api of [ElMessage, ElMessageBox, ElNotification]) {
    (api as unknown as ImperativeApi)._context = context;
  }
});
