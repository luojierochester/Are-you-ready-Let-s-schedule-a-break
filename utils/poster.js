/**
 * 纯前端 Canvas 2D 定档约饭邀请卡渲染器（1:1 还原 v2_screen5_poster.png）
 * - 严格使用 Canvas 2D（type="2d"），严禁 wx.createCanvasContext
 * - 锁定逻辑宽 750px、dpr = 1，高度动态计算且严格 <= 2400px
 * - 完整支持 > 6 人自动截断显示前 5 人 + `+X` 轻灰圆泡防溢出
 * - 导出后直接交由 wx.previewImage 零相册权限保存/发群
 */

const ui = require('./ui');

const POSTER_WIDTH = 750;
const MAX_POSTER_HEIGHT = 2400;
const FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';

/**
 * 兼容全版本小程序的圆角矩形路径绘制（使用标准 arcTo，严禁依赖 ctx.roundRect）
 */
function pathRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(Number(r) || 0, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * 仅顶部圆角矩形路径（使用标准 arcTo，全版本兼容）
 */
function pathTopRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(Number(r) || 0, w / 2, h));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x, y + h);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * 按最大宽度将文本折行（最多 maxLines 行，末行超长加省略号）
 */
function wrapText(ctx, text, maxWidth, maxLines) {
  const chars = Array.from(String(text || '').trim());
  if (chars.length === 0) return [''];
  const lines = [];
  let line = '';

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const testLine = line + ch;
    if (ctx.measureText(testLine).width > maxWidth && line.length > 0) {
      lines.push(line);
      line = ch;
      if (lines.length >= maxLines) {
        break;
      }
    } else {
      line = testLine;
    }
  }

  if (lines.length < maxLines && line) {
    lines.push(line);
  } else if (lines.length >= maxLines) {
    // 确保最后一行带省略号（按码点安全截断，不破坏 Emoji 代理对）
    let lastChars = Array.from(lines[maxLines - 1]);
    while (lastChars.length > 1 && ctx.measureText(lastChars.join('') + '…').width > maxWidth) {
      lastChars.pop();
    }
    lines[maxLines - 1] = lastChars.join('') + '…';
  }

  return lines;
}

/**
 * 渲染定档邀请卡海报并返回临时 PNG 文件路径
 * @param {object} pageCtx 小程序 Page 实例（传 this）
 * @param {string} canvasSelector 例如 '#invitePosterCanvas'
 * @param {object} data 海报数据
 * @returns {Promise<{ tempFilePath: string, width: number, height: number }>}
 */
function renderInvitePoster(pageCtx, canvasSelector, data) {
  return new Promise(function (resolve, reject) {
    if (!pageCtx || typeof wx === 'undefined') {
      reject(new Error('缺少页面上下文'));
      return;
    }

    const query = wx.createSelectorQuery().in(pageCtx);
    query
      .select(canvasSelector || '#invitePosterCanvas')
      .fields({ node: true, size: true })
      .exec(function (res) {
        const nodeWrap = res && res[0];
        if (!nodeWrap || !nodeWrap.node) {
          reject(new Error('画布初始化失败，请重试'));
          return;
        }

        const canvas = nodeWrap.node;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('无法获取 Canvas 2D 上下文'));
          return;
        }

        const title = String(data.title || '好友聚会').trim();
        const monthText = String(data.monthText || '1月');
        const dayText = String(data.dayText || '1');
        const timeTitle = String(data.timeTitle || '待定时间');
        const timeSub = String(data.timeSub || '');
        const spotName = String(data.spotName || '').trim();
        const spotAddress = String(data.spotAddress || '').trim();
        const spotSub = ui.normalizeSpotSubLabel(data.spotSub);
        const roomCode = String(data.roomCode || '').toUpperCase();
        const rawAttendees = Array.isArray(data.attendees) ? data.attendees : [];
        const totalAttendees = Math.max(Number(data.attendeeCount) || 0, rawAttendees.length);

        // 先复位矩阵并用临时字号测算标题行数，以动态计算精准卡片高度
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        const outerPadX = 36;
        const outerPadY = 44;
        const cardX = outerPadX;
        const cardY = outerPadY;
        const cardW = POSTER_WIDTH - outerPadX * 2; // 678px
        const innerPadX = 46;
        const contentW = cardW - innerPadX * 2;

        ctx.font = '700 54px ' + FONT_FAMILY;
        const titleLines = wrapText(ctx, title, contentW, 2);
        const titleLineH = 68;
        const heroH = 148 + titleLines.length * titleLineH + 34;

        const hasSpot = Boolean(spotName);
        const bodyTopPad = 44;
        const row1H = 116;
        const rowGap = hasSpot ? 38 : 0;
        const row2H = hasSpot ? 108 : 0;
        const dividerBlockH = 42 + 2 + 34;
        const attendeesTitleH = 38;
        const attendeesRowH = rawAttendees.length > 0 ? 114 : 20;
        const stubTopGap = 38;
        const stubH = 98;
        const bodyBottomPad = 36;

        const bodyH =
          bodyTopPad +
          row1H +
          rowGap +
          row2H +
          dividerBlockH +
          attendeesTitleH +
          attendeesRowH +
          stubTopGap +
          stubH +
          bodyBottomPad;

        const cardH = heroH + bodyH;
        const finalHeight = Math.min(MAX_POSTER_HEIGHT, Math.ceil(cardY + cardH + outerPadY));

        // 锁定逻辑宽 750px，dpr = 1（杜绝真机高分屏 OOM 与模糊）
        canvas.width = POSTER_WIDTH;
        canvas.height = finalHeight;
        ctx.setTransform(1, 0, 0, 1, 0, 0);

        // 1. 铺底色（Apple 浅雾灰背景）
        ctx.fillStyle = '#F5F5F7';
        ctx.fillRect(0, 0, POSTER_WIDTH, finalHeight);

        // 2. 卡片主体阴影 + 纯白卡片底
        ctx.save();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.08)';
        ctx.shadowBlur = 32;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 12;
        pathRoundedRect(ctx, cardX, cardY, cardW, cardH, 50);
        ctx.fillStyle = '#FFFFFF';
        ctx.fill();
        ctx.restore();

        // 3. 顶部柔薄荷冰蓝渐变头图区
        ctx.save();
        pathTopRoundedRect(ctx, cardX, cardY, cardW, heroH, 50);
        ctx.clip();
        const heroGrad = ctx.createLinearGradient(cardX, cardY, cardX + cardW, cardY + heroH);
        heroGrad.addColorStop(0, '#E8F7EE');
        heroGrad.addColorStop(0.55, '#EDF4FF');
        heroGrad.addColorStop(1, '#F8FAFE');
        ctx.fillStyle = heroGrad;
        ctx.fillRect(cardX, cardY, cardW, heroH);
        ctx.restore();

        // 头图底部细分隔线
        ctx.fillStyle = 'rgba(0, 0, 0, 0.04)';
        ctx.fillRect(cardX, cardY + heroH - 1.5, cardW, 1.5);

        // 4. `✓ 约好了` 胶囊
        const badgeX = cardX + innerPadX;
        const badgeY = cardY + 46;
        const badgeW = 166;
        const badgeH = 58;
        pathRoundedRect(ctx, badgeX, badgeY, badgeW, badgeH, 29);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.86)';
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(52, 199, 89, 0.28)';
        ctx.stroke();

        // 绿色向量对勾
        ctx.save();
        ctx.strokeStyle = '#1A8738';
        ctx.lineWidth = 4.2;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(badgeX + 26, badgeY + 30);
        ctx.lineTo(badgeX + 35, badgeY + 39);
        ctx.lineTo(badgeX + 51, badgeY + 21);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = '#1A8738';
        ctx.font = '600 28px ' + FONT_FAMILY;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        ctx.fillText('约好了', badgeX + 64, badgeY + badgeH / 2 + 1);

        // 5. 大标题
        ctx.fillStyle = '#1D1D1F';
        ctx.font = '700 54px ' + FONT_FAMILY;
        ctx.textBaseline = 'top';
        ctx.textAlign = 'left';
        const titleStartY = badgeY + badgeH + 34;
        for (let i = 0; i < titleLines.length; i++) {
          ctx.fillText(titleLines[i], badgeX, titleStartY + i * titleLineH);
        }

        // 6. 正文 Row 1: Apple 日历微章 + 日期时间
        const row1Y = cardY + heroH + bodyTopPad;
        const calW = 104;
        const calH = 112;
        const calR = 26;

        // 日历底框
        ctx.save();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.04)';
        ctx.shadowBlur = 10;
        ctx.shadowOffsetY = 4;
        pathRoundedRect(ctx, badgeX, row1Y, calW, calH, calR);
        ctx.fillStyle = '#FFFFFF';
        ctx.fill();
        ctx.restore();

        // 日历红顶条
        ctx.save();
        pathTopRoundedRect(ctx, badgeX, row1Y, calW, 38, calR);
        ctx.fillStyle = '#FF3B30';
        ctx.fill();
        ctx.restore();

        // 日历边框
        pathRoundedRect(ctx, badgeX, row1Y, calW, calH, calR);
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#E5E5EA';
        ctx.stroke();

        // 日历月份与日期数字
        ctx.fillStyle = '#FFFFFF';
        ctx.font = '600 24px ' + FONT_FAMILY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(monthText, badgeX + calW / 2, row1Y + 20);

        ctx.fillStyle = '#1D1D1F';
        ctx.font = '700 46px ' + FONT_FAMILY;
        ctx.fillText(dayText, badgeX + calW / 2, row1Y + 38 + (calH - 38) / 2 + 2);

        // 日期时间大字 + 见面副时间
        const textColX = badgeX + calW + 30;
        const textColMaxW = cardX + cardW - innerPadX - textColX;

        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillStyle = '#1D1D1F';
        const timeCharLen = Array.from(timeTitle).length;
        const timeFontSize = timeCharLen > 12 ? 36 : (timeCharLen > 9 ? 40 : 46);
        ctx.font = '700 ' + timeFontSize + 'px ' + FONT_FAMILY;
        const safeTimeTitle = wrapText(ctx, timeTitle, textColMaxW, 1)[0];
        ctx.fillText(safeTimeTitle, textColX, row1Y + 8);

        if (timeSub) {
          ctx.fillStyle = '#6E6E73';
          ctx.font = '500 32px ' + FONT_FAMILY;
          const safeTimeSub = wrapText(ctx, timeSub, textColMaxW, 1)[0];
          ctx.fillText(safeTimeSub, textColX, row1Y + 68);
        }

        // 7. 正文 Row 2: 定位图标 + 大字餐厅名 + 绿字副标签
        let cursorY = row1Y + row1H;
        if (hasSpot) {
          const row2Y = cursorY + rowGap;
          const locSize = 104;
          pathRoundedRect(ctx, badgeX, row2Y, locSize, locSize, 26);
          ctx.fillStyle = '#EAF3FF';
          ctx.fill();

          // 绘制精简苹果风定位 Pin
          const pinCx = badgeX + locSize / 2;
          const pinCy = row2Y + locSize / 2 - 4;
          ctx.save();
          ctx.strokeStyle = '#007AFF';
          ctx.lineWidth = 4.2;
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          ctx.beginPath();
          ctx.arc(pinCx, pinCy - 2, 16, Math.PI * 0.85, Math.PI * 2.15, false);
          ctx.lineTo(pinCx, pinCy + 26);
          ctx.closePath();
          ctx.stroke();

          ctx.beginPath();
          ctx.arc(pinCx, pinCy - 2, 6, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();

          // 地点名与大致位置（优先显示精准区域地址，否则显示柔和共识文案）
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          ctx.fillStyle = '#1D1D1F';
          const spotFontSize = Array.from(spotName).length > 8 ? 38 : 46;
          ctx.font = '700 ' + spotFontSize + 'px ' + FONT_FAMILY;
          const safeSpotName = wrapText(ctx, spotName, textColMaxW, 1)[0];
          ctx.fillText(safeSpotName, textColX, row2Y + 8);

          const secondSpotLine = spotAddress || spotSub;
          if (secondSpotLine) {
            const isGreenHint = !spotAddress && secondSpotLine.indexOf('没人反对') !== -1;
            ctx.fillStyle = isGreenHint ? '#1A8738' : '#8E8E93';
            ctx.font = '500 28px ' + FONT_FAMILY;
            const safeSpotSub = wrapText(ctx, secondSpotLine, textColMaxW, 1)[0];
            ctx.fillText(safeSpotSub, textColX, row2Y + 68);
          }

          cursorY = row2Y + row2H;
        }

        // 8. 细分隔线
        const dividerY = cursorY + 42;
        ctx.fillStyle = '#F0F0F5';
        ctx.fillRect(badgeX, dividerY, contentW, 2);

        // 9. 一起去 · N人 + 轻头像横排（严格处理 > 6 人防溢出：前 5 人 + '+X' 灰泡）
        const attTitleY = dividerY + 34;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillStyle = '#6E6E73';
        ctx.font = '500 28px ' + FONT_FAMILY;
        ctx.fillText('一起去 · ' + totalAttendees + '人', badgeX, attTitleY);

        const displaySlots = [];
        if (rawAttendees.length > 6) {
          for (let i = 0; i < 5; i++) {
            const p = rawAttendees[i];
            const pal = ui.getAvatarPalette(p.clientUid || p.nickname, i, p.avatarColor);
            displaySlots.push({
              char: ui.getAvatarChar(p.nickname),
              name: ui.truncateText(p.nickname, 3),
              bg: pal.bg,
              fg: pal.fg
            });
          }
          displaySlots.push({
            char: '+' + Math.max(1, totalAttendees - 5),
            name: '等' + totalAttendees + '人',
            bg: '#F2F2F7',
            fg: '#6E6E73',
            isOverflow: true
          });
        } else {
          for (let i = 0; i < rawAttendees.length; i++) {
            const p = rawAttendees[i];
            const pal = ui.getAvatarPalette(p.clientUid || p.nickname, i, p.avatarColor);
            displaySlots.push({
              char: ui.getAvatarChar(p.nickname),
              name: ui.truncateText(p.nickname, 3),
              bg: pal.bg,
              fg: pal.fg
            });
          }
        }

        const attRowY = attTitleY + attendeesTitleH + 14;
        const slotCount = Math.max(displaySlots.length, 1);
        const colCount = Math.min(6, Math.max(slotCount, 4));
        const colW = contentW / colCount;
        const circleR = 33;

        for (let i = 0; i < displaySlots.length; i++) {
          const item = displaySlots[i];
          const cx = badgeX + colW * i + colW / 2;
          const cy = attRowY + circleR;

          ctx.beginPath();
          ctx.arc(cx, cy, circleR, 0, Math.PI * 2);
          ctx.fillStyle = item.bg;
          ctx.fill();

          ctx.fillStyle = item.fg;
          ctx.font = (item.isOverflow ? '600 24px ' : '600 28px ') + FONT_FAMILY;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(item.char, cx, cy + 1);

          ctx.fillStyle = item.isOverflow ? '#6E6E73' : '#1D1D1F';
          ctx.font = '500 24px ' + FONT_FAMILY;
          ctx.textBaseline = 'top';
          ctx.fillText(item.name, cx, cy + circleR + 12);
        }

        // 10. 虚线票根底栏：左 齐了么，右 口令 XXXXXX
        const stubY = attTitleY + attendeesTitleH + attendeesRowH + stubTopGap;
        ctx.save();
        ctx.beginPath();
        ctx.setLineDash([10, 10]);
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#E5E5EA';
        ctx.moveTo(badgeX, stubY);
        ctx.lineTo(badgeX + contentW, stubY);
        ctx.stroke();
        ctx.restore();

        const footerCenterY = stubY + 58;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#1D1D1F';
        ctx.font = '600 34px ' + FONT_FAMILY;
        ctx.fillText('齐了么', badgeX, footerCenterY);

        if (roomCode) {
          ctx.font = '500 25px ' + FONT_FAMILY;
          const labelW = ctx.measureText('口令').width;
          ctx.font = '600 30px ' + FONT_FAMILY;
          const codeW = ctx.measureText(roomCode).width;
          const pillW = Math.ceil(labelW + codeW + 64);
          const pillH = 64;
          const pillX = badgeX + contentW - pillW;
          const pillY = footerCenterY - pillH / 2;

          pathRoundedRect(ctx, pillX, pillY, pillW, pillH, 32);
          ctx.fillStyle = '#F5F5F7';
          ctx.fill();

          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#6E6E73';
          ctx.font = '500 25px ' + FONT_FAMILY;
          ctx.fillText('口令', pillX + 26, footerCenterY + 1);

          ctx.fillStyle = '#1D1D1F';
          ctx.font = '600 30px ' + FONT_FAMILY;
          ctx.fillText(roomCode, pillX + 26 + labelW + 12, footerCenterY + 1);
        }

        // 等待 150ms 渲染缓冲再导出 PNG 临时文件，杜绝真机偶发白图（零相册权限依赖）
        setTimeout(function () {
          wx.canvasToTempFilePath({
            canvas,
            x: 0,
            y: 0,
            width: POSTER_WIDTH,
            height: finalHeight,
            destWidth: POSTER_WIDTH,
            destHeight: finalHeight,
            fileType: 'png',
            quality: 1,
            success(exportRes) {
              resolve({
                tempFilePath: exportRes.tempFilePath,
                width: POSTER_WIDTH,
                height: finalHeight
              });
            },
            fail(err) {
              reject(err || new Error('导出邀请卡图片失败'));
            }
          });
        }, 150);
      });
  });
}

module.exports = {
  POSTER_WIDTH,
  MAX_POSTER_HEIGHT,
  pathRoundedRect,
  pathTopRoundedRect,
  wrapText,
  renderInvitePoster
};
