import { escapeHtml, formatTtlText } from '../api.js';
import { ICONS } from '../ui/shared.js';

export function renderModalHtml(modalState, accountEmail, { canAddProfile = false } = {}) {
  const profileLabel = modalState.profileLabel || '主账号';
  const isPrimary = modalState.isPrimary !== false;
  const currentEmail = modalState.currentEmail || accountEmail || '';
  const verb = currentEmail ? '切换账号' : '登录账号';
  const isCreateMode = Boolean(
    canAddProfile && modalState.mode === 'create' && modalState.phase !== 'success'
  );

  const modeSegHtml =
    canAddProfile && modalState.phase !== 'success' && !modalState.submitting && !modalState.creating
      ? `
        <div class="agy-seg agy-modal-mode-seg" role="tablist" aria-label="账号操作方式">
          <button type="button" role="tab" aria-selected="${!isCreateMode ? 'true' : 'false'}" class="agy-seg-btn ${
            !isCreateMode ? 'is-active' : ''
          }" data-action="modal-mode" data-value="relogin">${escapeHtml(
            `${currentEmail ? '重登当前' : '登录当前'}（${profileLabel}）`
          )}</button>
          <button type="button" role="tab" aria-selected="${isCreateMode ? 'true' : 'false'}" class="agy-seg-btn ${
            isCreateMode ? 'is-active' : ''
          }" data-action="modal-mode" data-value="create">+ 新增账号 Profile</button>
        </div>
      `
      : '';

  const errorHtml = modalState.error
    ? `<div class="agy-modal-error">${escapeHtml(modalState.error)}</div>`
    : '';

  if (isCreateMode) {
    return `
      <div class="agy-modal-box">
        <div class="agy-modal-head">
          <h3 class="agy-modal-title">新增账号 Profile</h3>
          <button type="button" class="agy-modal-close" id="agy-modal-close-btn" data-action="modal-cancel" aria-label="关闭" ${
            modalState.creating ? 'disabled' : ''
          }>✕</button>
        </div>
        ${modeSegHtml}
        <div class="agy-modal-meta">
          <div>将创建独立隔离目录（HOME）并立即启动 Google OAuth 授权，<strong>不会影响主账号及其他已有账号</strong>。</div>
        </div>
        <div class="agy-step">
          <div class="agy-step-title">输入新 Profile 名称</div>
          <div class="agy-step-desc">创建并完成授权后，将自动出现在顶部 Profile 切换条与多账号管理列表中：</div>
          <input
            type="text"
            class="agy-input"
            id="agy-modal-new-profile-input"
            maxlength="24"
            placeholder="输入新 Profile 名称（如：副账号 2 / 工作号）"
            value="${escapeHtml(modalState.newProfileLabel || '')}"
            autocomplete="off"
            ${modalState.creating ? 'disabled' : ''}
          />
          ${errorHtml}
        </div>
        <div class="agy-modal-foot">
          <button type="button" class="agy-btn" id="agy-modal-cancel-btn" data-action="modal-cancel" ${
            modalState.creating ? 'disabled' : ''
          }>取消</button>
          <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" id="agy-modal-create-login-btn" data-action="modal-create-and-login" ${
            modalState.creating ? 'disabled' : ''
          }>${modalState.creating ? '创建中...' : '创建并获取授权链接'}</button>
        </div>
      </div>
    `;
  }

  if (modalState.phase === 'loading') {
    return `
      <div class="agy-modal-box">
        <div class="agy-modal-head">
          <h3 class="agy-modal-title">${escapeHtml(`${verb} · ${profileLabel}`)}</h3>
          <button type="button" class="agy-modal-close" id="agy-modal-close-btn" data-action="modal-cancel" aria-label="关闭">✕</button>
        </div>
        ${modeSegHtml}
        <div class="agy-modal-center">
          ${ICONS.spinner}
          <div class="agy-modal-status-text">正在为「${escapeHtml(profileLabel)}」启动官方无头 OAuth 登录，请稍候...</div>
        </div>
        <div class="agy-modal-foot">
          <button type="button" class="agy-btn" id="agy-modal-cancel-btn" data-action="modal-cancel">取消</button>
        </div>
      </div>
    `;
  }

  if (modalState.phase === 'success') {
    const successGuidance = isPrimary
      ? '额度与支持模型列表已同步更新。<strong>新开的 agy / Orca 对话</strong>将自动使用新账号；换号前已经打开的长驻 Orca 会话内存仍持有旧凭证，需新建或重启会话后生效。'
      : '额度与支持模型列表已同步更新。此账号凭证保存在独立隔离目录中，<strong>不会影响主账号的本地 agy / Orca 会话</strong>。';

    return `
      <div class="agy-modal-box">
        <div class="agy-modal-head">
          <h3 class="agy-modal-title">${escapeHtml(`${profileLabel} 登录成功`)}</h3>
          <button type="button" class="agy-modal-close" id="agy-modal-close-btn" data-action="modal-close" aria-label="关闭">✕</button>
        </div>
        <div class="agy-modal-center">
          ${ICONS.checkCircle}
          <div class="agy-modal-email-ok">已登录：${escapeHtml(modalState.newEmail || currentEmail || '完成')}</div>
          <div class="agy-note-box">${successGuidance}</div>
        </div>
        <div class="agy-modal-foot">
          <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" id="agy-modal-done-btn" data-action="modal-close">完成</button>
        </div>
      </div>
    `;
  }

  const busyModal = Boolean(modalState.submitting || modalState.creating);
  const actionBtnHtml = modalState.sessionClosed
    ? `<button type="button" class="agy-btn agy-btn-primary agy-btn-lg" id="agy-modal-regen-btn" data-action="modal-regen" ${
        busyModal ? 'disabled' : ''
      }>重新生成链接</button>`
    : `<button type="button" class="agy-btn" id="agy-modal-regen-btn" data-action="modal-regen" ${
        busyModal ? 'disabled' : ''
      }>重新生成链接</button>
       <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" id="agy-modal-submit-btn" data-action="modal-submit" ${
         busyModal ? 'disabled' : ''
       }>${modalState.submitting ? '验证中...' : '提交完成登录'}</button>`;
  const hasUsableUrl = Boolean(modalState.authUrl && !modalState.sessionClosed);
  const oauthLinkHtml = hasUsableUrl
    ? `<a class="agy-btn agy-btn-primary agy-btn-lg" href="${escapeHtml(
        modalState.authUrl
      )}" target="_blank" rel="noopener noreferrer" id="agy-open-oauth-link">打开 Google 授权页 ↗</a>`
    : `<button type="button" class="agy-btn agy-btn-primary agy-btn-lg" id="agy-open-oauth-link" disabled>打开 Google 授权页 ↗</button>`;

  return `
    <div class="agy-modal-box">
      <div class="agy-modal-head">
        <h3 class="agy-modal-title">${escapeHtml(`${verb} · ${profileLabel}`)}</h3>
        <button type="button" class="agy-modal-close" id="agy-modal-close-btn" data-action="modal-cancel" aria-label="关闭" ${
          modalState.submitting ? 'disabled' : ''
        }>✕</button>
      </div>
      ${modeSegHtml}
      <div class="agy-modal-meta">
        <div>目标 Profile：<strong>${escapeHtml(profileLabel)}</strong>（${isPrimary ? '主账号 · 宿主机默认环境' : '隔离目录 · 不影响主账号'}）</div>
        <div>当前状态：<strong>${escapeHtml(currentEmail || '尚未登录')}</strong></div>
        <div>中途取消或超时不会影响任何已登录账号。</div>
        ${
          modalState.expiresAt && !modalState.sessionClosed
            ? `<div>会话状态：<span class="agy-modal-ttl" id="agy-auth-ttl">${escapeHtml(
                formatTtlText(modalState.expiresAt)
              )}</span></div>`
            : ''
        }
      </div>
      <div class="agy-step">
        <div class="agy-step-title">第 1 步 — 在浏览器完成 Google 授权</div>
        <div class="agy-step-desc">点击下方按钮直接唤起浏览器，选择要绑定到「${escapeHtml(profileLabel)}」的 Google 账号并确认授权：</div>
        <div class="agy-step-btns">
          ${oauthLinkHtml}
          <button type="button" class="agy-btn agy-btn-lg" id="agy-copy-oauth-btn" data-action="modal-copy" ${
            hasUsableUrl ? '' : 'disabled'
          }>${modalState.copied ? '已复制 ✓' : '复制链接'}</button>
        </div>
      </div>
      <div class="agy-step">
        <div class="agy-step-title">第 2 步 — 粘贴授权码或回调链接</div>
        <div class="agy-step-desc">完成授权后，复制官方页面显示的授权码（或完整回调网址）粘贴到下方：</div>
        <input
          type="text"
          class="agy-input"
          id="agy-auth-code-input"
          placeholder="粘贴授权码或完整回调 URL"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          ${modalState.submitting || modalState.sessionClosed ? 'disabled' : ''}
        />
        ${errorHtml}
      </div>
      <div class="agy-modal-foot">
        <button type="button" class="agy-btn" id="agy-modal-cancel-btn" data-action="modal-cancel" ${
          modalState.submitting ? 'disabled' : ''
        }>取消</button>
        ${actionBtnHtml}
      </div>
    </div>
  `;
}
