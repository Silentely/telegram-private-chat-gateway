import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import { renderVerifyPage, renderVerifyErrorPage } from '../../src/verify-page.js';

describe('verify-page', () => {
  const page = renderVerifyPage({
    siteKey: '0x4AAAAAAA-test',
    code: 'abc<123>',
    userId: '42&1',
    workerUrl: 'https://gw.example.workers.dev',
  });

  it('渲染时替换全部模板变量并转义用户输入', () => {
    expect(page).not.toContain('{{SITE_KEY}}');
    expect(page).not.toContain('{{CODE}}');
    expect(page).not.toContain('{{USER_ID}}');
    expect(page).not.toContain('{{WORKER_URL}}');
    // 用户可控输入需转义，防止注入页面结构（data 属性承载，不参与可见文案）
    expect(page).toContain('0x4AAAAAAA-test');
    expect(page).toContain('abc&lt;123&gt;');
    expect(page).toContain('42&amp;1');
  });

  it('页脚不直接展示用户 ID 与验证码（转为 data 属性承载）', () => {
    expect(page).toContain('data-user-id="42&amp;1"');
    expect(page).toContain('data-code="abc&lt;123&gt;"');
    // 可见文案中不应出现调试风格的 User:/Code: 标签
    expect(page).not.toContain('Code:');
    expect(page).toContain('id="footer-status"');
  });

  it('页脚状态行随验证状态更新', () => {
    expect(page).toContain('正在验证身份…');
    expect(page).toContain('验证已完成，本页可关闭');
    expect(page).toContain('验证未完成，可稍后重试');
  });

  it('暗色模式跟随系统偏好并提供颜色主题声明', () => {
    expect(page).toContain('prefers-color-scheme: dark');
    expect(page).toContain('color-scheme');
    expect(page).toContain('theme-color');
    // 主题不应硬编码为 light：由脚本按系统偏好动态设置，避免暗色用户看到亮色闪烁
    expect(page).not.toContain('data-theme="light"');
    expect(page).toContain("setAttribute('data-theme', theme)");
  });

  it('状态区具备加载动画、无障碍与成功/错误样式', () => {
    expect(page).toContain('spinner');
    expect(page).toContain('aria-live');
    expect(page).toContain('role="status"');
    expect(page).toContain('aria-atomic="true"');
    expect(page).toContain('#status.success');
    expect(page).toContain('#status.error');
  });

  it('初始显示加载状态且保留 Turnstile 错误码提示', () => {
    expect(page).toContain('正在加载验证组件');
    expect(page).toContain('110200');
    expect(page).toContain('110110');
    expect(page).toContain('110600');
  });

  it('保留返回 Telegram 按钮与 Turnstile 组件挂载点', () => {
    expect(page).toContain('cf-turnstile');
    expect(page).toContain('id="back-btn"');
    expect(page).toContain('tg://resolve');
  });

  it('验证完成提示待发消息已排队，且返回链接指向配置的机器人', () => {
    const html = renderVerifyPage({
      siteKey: 'test-key', code: 'sample', userId: '42', workerUrl: 'https://worker.test',
      botUsername: '@ExampleSupportBot',
    });
    expect(html).toContain('href="https://t.me/ExampleSupportBot"');
    expect(html).toContain('返回机器人对话');
    expect(html).toContain('条消息已排队');
    expect(html).not.toContain('数秒内送达');
  });

  it('错误页同样提供可信的机器人链接，非法配置回退到 Telegram', () => {
    expect(renderVerifyErrorPage({ botUsername: 'ExampleSupportBot' }))
      .toContain('href="https://t.me/ExampleSupportBot"');
    const invalid = renderVerifyErrorPage({ botUsername: 'evil.invalid/?x="bad"' });
    expect(invalid).toContain('href="tg://resolve"');
    expect(invalid).not.toContain('evil.invalid');
  });

  it('返回 Telegram 按钮默认可见（加载/失败态用户也可返回，而非仅成功后才出现）', () => {
    // 按钮不应初始隐藏：用户误入页面或验证失败时需要随时能返回 Telegram
    expect(page).not.toContain('#back-btn{display:none}');
    expect(page).not.toContain("btn.style.display = 'inline-block'");
  });

  it('返回 Telegram 按钮拥有键盘焦点可见反馈', () => {
    expect(page).toContain('#back-btn:focus-visible');
  });

  it('Turnstile 错误只向用户展示友好提示，排障详情默认折叠', () => {
    // 用户可见文案不再夹带管理员排障细节（域名授权/Site Key 等）
    expect(page).toContain('验证组件加载失败，请刷新重试');
    // 排障详情收敛到可折叠容器，仅管理员排障时展开；错误码映射仍保留
    expect(page).toContain('id="tech-detail"');
    expect(page).toContain('<details');
    expect(page).toContain('110200');
    expect(page).toContain('110110');
    expect(page).toContain('110600');
    // 部署术语只允许出现在折叠的技术详情里，不得出现在用户可见主文案中
    expect(page.indexOf('Hostname')).toBeGreaterThan(page.indexOf('id="tech-detail"'));
  });

  it('未知 Turnstile 错误码兜底为「未知错误」展示，不泄露原始码给用户主文案', () => {
    // 未知错误码分支：detailEl 展示「错误码 + 未知错误」，用户主状态只显示友好提示
    expect(page).toContain('未知错误');
    // 主状态文案始终是友好提示，不直接出现错误码
    expect(page).not.toContain('300099');
  });

  it('失败/网络错误后复位 submitted 并重置 Turnstile，允许用户重试', () => {
    // 服务端失败（turnstile_failed 等）与网络失败两条路径都要复位并重置组件
    const occurrences = page.match(/submitted = false;/g) || [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
    expect(page).toContain('window.turnstile.reset()');
    expect(page).toContain('if (window.turnstile)');
  });

  it('Turnstile siteverify 常见错误码映射为用户可读文案', () => {
    expect(page).toContain("'timeout-or-duplicate':");
    expect(page).toContain('验证令牌已使用或过期');
    expect(page).toContain("'invalid-input-secret':");
    expect(page).toContain("'missing-input-response':");
    // 未映射错误码仍走「验证失败 + detail」兜底
    expect(page).toContain("'验证失败: ' + (data.detail || data.error || '未知错误')");
  });

  it('页面标题随验证状态更新，便于多标签页识别', () => {
    expect(page).toContain("'✅ 验证成功'");
    expect(page).toContain("'❌ 验证失败'");
  });

  it('过期提示分钟数由参数注入且缺省兜底为 10', () => {
    const withMinutes = renderVerifyPage({
      siteKey: 'k', code: 'c', userId: '1', workerUrl: 'https://x.workers.dev',
      verifyExpireMinutes: 5,
    });
    expect(withMinutes).toContain('约 5 分钟');
    // 未传参时兜底 10，且模板占位符必须被替换干净
    expect(page).toContain('约 10 分钟');
    expect(page).not.toContain('{{VERIFY_EXPIRE_MINUTES}}');
  });

  it('尊重系统减弱动态偏好：关闭动画且保留静态样式', () => {
    expect(page).toContain('@media (prefers-reduced-motion: reduce)');
    expect(page).toContain('animation:none');
    // 正常模式下动画仍保留
    expect(page).toContain('@keyframes spin');
  });

  it('关闭移动端电话号码自动识别（防止验证码被误识别为电话）', () => {
    expect(page).toContain('name="format-detection" content="telephone=no"');
  });

  it('装饰性图标对读屏器隐藏', () => {
    expect(page).toContain('<div class="icon" aria-hidden="true">');
  });

  it('页脚突出项目来源（GitHub 链接，新窗口 + noopener）', () => {
    const repo = 'https://github.com/Silentely/telegram-private-chat-gateway';
    expect(page).toContain(repo);
    expect(page).toContain('target="_blank"');
    expect(page).toContain('rel="noopener noreferrer"');
    expect(page).toContain('项目地址 GitHub');
    // 错误页同样携带来源链接
    const errorPage = renderVerifyErrorPage({ message: '原因' });
    expect(errorPage).toContain(repo);
  });

  it('移动端适配：viewport-fit=cover 与安全区 padding', () => {
    expect(page).toContain('viewport-fit=cover');
    expect(page).toContain('env(safe-area-inset-left)');
    expect(page).toContain('env(safe-area-inset-bottom)');
  });

  it('验证成功后隐藏 Turnstile 组件，避免残留交互', () => {
    expect(page).toContain("turnstileContainer.style.display = 'none'");
    expect(page).toContain("document.querySelector('.turnstile-container')");
    // 键盘用户：成功后聚焦返回按钮
    expect(page).toContain("backBtn.focus()");
  });

  it('渲染输出的内联脚本语法有效（模板字符串内 JS 转义序列防回归）', () => {
    // 模板字面量会把 '\n' 求值为真实换行，导致输出脚本 SyntaxError（生产曾因此全块脚本失效）；
    // 字符串断言无法发现此类问题，必须用真实解析器编译验证。
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const source of scripts) {
      expect(() => new vm.Script(source)).not.toThrow();
    }
  });

  it('禁用 JavaScript 时提供 noscript 降级引导（验证依赖 JS 提交）', () => {
    expect(page).toContain('<noscript>');
    expect(page).toContain('</noscript>');
    expect(page).toMatch(/<noscript>[\s\S]*?JavaScript[\s\S]*?<\/noscript>/);
  });
});

describe('verify-page error page', () => {
  it('渲染错误提示并转义用户可控内容', () => {
    const page = renderVerifyErrorPage({ message: '缺少参数<坏>', hint: '请重新发送消息' });
    expect(page).toContain('缺少参数&lt;坏&gt;');
    expect(page).toContain('请重新发送消息');
    expect(page).toContain('tg://resolve');
    expect(page).toContain('prefers-color-scheme: dark');
  });

  it('无 hint 时只渲染 message，且默认值兜底', () => {
    const page = renderVerifyErrorPage();
    expect(page).toContain('验证链接无效或已失效');
    // desc 区无 <br> 分隔（hint 缺失时不出现空行噪音）；页脚来源链接的 <br> 不属于 desc
    const desc = page.match(/<p class="desc">([\s\S]*?)<\/p>/)?.[1] || '';
    expect(desc).not.toContain('<br>');
    expect(page).not.toContain('{{DESC}}');
  });

  it('message 与 hint 同时存在时以换行分隔', () => {
    const page = renderVerifyErrorPage({ message: '原因', hint: '引导' });
    expect(page).toContain('原因<br>引导');
  });

  it('错误页标题与「验证不可用」状态一致，便于多标签页识别', () => {
    const page = renderVerifyErrorPage({ message: '原因' });
    expect(page).toContain('<title>验证不可用</title>');
  });

  it('错误页页脚不重复注入的引导语（下一步引导归 hint，页脚只留品牌行）', () => {
    const page = renderVerifyErrorPage({
      message: '验证链接缺少必要参数或系统未配置 Turnstile。',
      hint: '请返回 Telegram 后向机器人重新发送消息获取新链接。',
    });
    const occurrences = page.match(/重新发送消息获取新链接/g) || [];
    expect(occurrences.length).toBe(1);
    expect(page).toContain('私聊网关 · 人机验证');
  });
});
