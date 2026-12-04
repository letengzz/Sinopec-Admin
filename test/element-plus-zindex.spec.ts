/**
 * 命令式弹窗（ElMessageBox / ElMessage）必须与抽屉共用层级计数器。
 *
 * 回归场景：打开工资设置抽屉 → 点「删除模板」→ 确认框被抽屉盖住，
 * 关掉抽屉才能点确定。根因是 @element-plus/nuxt 按需导入时命令式 API
 * 没有 app context，各自从 2000 重新数层级；抽屉每开一次就涨一级，
 * 几次之后就压过确认框。修复见 app/plugins/05.element-plus-context.ts。
 *
 * 这里直接量 el-overlay 上的 z-index：抽屉反复开关后，确认框与提示
 * 都必须排在抽屉之上。
 */
// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref } from 'vue';
import {
  ElConfigProvider,
  ElDrawer,
  ElMessage,
  ElMessageBox,
  ZINDEX_INJECTION_KEY,
} from 'element-plus';

type ImperativeApi = { _context: unknown };

/** 模拟 Nuxt 环境：app 级提供共享计数器 + 命令式 API 继承 app 上下文。 */
function buildApp(): { app: ReturnType<typeof createApp>; open: ReturnType<typeof ref<boolean>> } {
  const open = ref(false);
  const Demo = defineComponent({
    setup() {
      return () =>
        h(ElConfigProvider, { zIndex: 3000 }, () =>
          h(ElDrawer, {
            modelValue: open.value,
            'onUpdate:modelValue': (value: boolean) => {
              open.value = value;
            },
            appendToBody: true,
            title: '工资设置',
          }),
        );
    },
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const app = createApp(Demo);
  app.provide(ZINDEX_INJECTION_KEY, { current: 0 });
  for (const api of [ElMessage, ElMessageBox]) {
    (api as unknown as ImperativeApi)._context = app._context;
  }
  app.mount(host);
  return { app, open };
}

function overlayZ(): { drawer: number; box: number; message: number } {
  const all = Array.from(document.querySelectorAll('.el-overlay'));
  const z = (node?: Element): number => Number((node as HTMLElement | undefined)?.style.zIndex || 0);
  return {
    drawer: z(all.find((node) => node.classList.contains('is-drawer'))),
    box: z(all.find((node) => node.classList.contains('is-message-box'))),
    message: z(Array.from(document.querySelectorAll('.el-message'))[0]),
  };
}

describe('Element Plus 命令式弹窗层级', () => {
  it('抽屉反复开关后，确认框与提示仍在抽屉之上', async () => {
    const { app, open } = buildApp();
    try {
      // 开关 8 次：抽屉的层级会从 3001 一路涨到 3010。
      for (let i = 0; i < 8; i += 1) {
        open.value = true;
        await nextTick();
        await nextTick();
        open.value = false;
        await nextTick();
        await nextTick();
      }
      open.value = true;
      await nextTick();
      await nextTick();

      void ElMessageBox.confirm('确认删除？', '删除模板').catch(() => undefined);
      ElMessage.success('已保存');
      await nextTick();
      await nextTick();
      await nextTick();

      const values = overlayZ();
      expect(values.drawer).toBeGreaterThan(3000);
      expect(values.box).toBeGreaterThan(values.drawer);
      expect(values.message).toBeGreaterThan(values.drawer);
    } finally {
      app.unmount();
      document.body.innerHTML = '';
    }
  });
});
