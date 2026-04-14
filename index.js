const {
  Client, GatewayIntentBits,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle,
  StringSelectMenuBuilder, Events, MessageFlags,
} = require('discord.js');
const { Client: NotionClient } = require('@notionhq/client');
require('dotenv').config();

// ── 憑證設定（從環境變數讀取）────────────────────────────
const DISCORD_TOKEN       = process.env.DISCORD_TOKEN;
const NOTION_TOKEN        = process.env.NOTION_TOKEN;
const TASKS_DB_ID         = process.env.TASKS_DB_ID;
const PROJECTS_DB_ID      = process.env.PROJECTS_DB_ID;
const HAKU_NOTION_USER_ID = process.env.HAKU_NOTION_USER_ID;

if (!DISCORD_TOKEN || !NOTION_TOKEN || !TASKS_DB_ID || !PROJECTS_DB_ID || !HAKU_NOTION_USER_ID) {
  console.error('❌ 缺少必要的環境變數，請確認 .env 設定正確');
  process.exit(1);
}

// ── 優先順序對映 ─────────────────────────────────────────
const PRIORITY_MAP = {
  '低': '◾️ 低',
  '中': '🔸 中',
  '高': '🔥 高',
};

// ── 相對日期計算 ─────────────────────────────────────────
function calcDueDate(value) {
  if (!value || value === '__none__') return '';
  const now = new Date();
  const map = {
    'today':   0,
    'tmr':     1,
    'd3':      3,
    'w1':      7,
    'w2':      14,
    'm1':      30,
  };
  const days = map[value];
  if (days === undefined) return '';
  now.setDate(now.getDate() + days);
  return now.toISOString().slice(0, 10); // YYYY-MM-DD
}

// ── Log 工具 ─────────────────────────────────────────────
function log(level, ...args) {
  const ts = new Date().toLocaleTimeString('zh-TW', { hour12: false });
  const prefix = { INFO: '📋', WARN: '⚠️ ', ERROR: '❌' }[level] || '  ';
  console.log(`[${ts}] ${prefix} ${args.join(' ')}`);
}

// ── 初始化 Clients ───────────────────────────────────────
const notion = new NotionClient({ auth: NOTION_TOKEN });

const discord = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// ── 暫存使用者選擇 ──────────────────────────────────────
// key: userId, value: { status, priority, projectId, projectName, dueValue }
const userSelections = new Map();

// ── 從 Notion 取得專案列表（快取 5 分鐘）────────────────
let projectsCache = [];
let projectsCacheTime = 0;
const CACHE_TTL = 5 * 60 * 1000;

async function getProjects() {
  if (Date.now() - projectsCacheTime < CACHE_TTL && projectsCache.length > 0) {
    return projectsCache;
  }
  try {
    log('INFO', '從 Notion 載入專案列表...');
    const res = await notion.databases.query({
      database_id: PROJECTS_DB_ID,
      page_size: 24,
    });
    projectsCache = res.results
      .map((page) => {
        const titleProp = page.properties['名稱'] ||
          Object.values(page.properties).find(p => p.type === 'title');
        const name = titleProp?.title?.[0]?.plain_text || '';
        return { id: page.id, name };
      })
      .filter((p) => p.name.length > 0);
    projectsCacheTime = Date.now();
    log('INFO', `載入 ${projectsCache.length} 個專案`);
  } catch (err) {
    log('WARN', '取得專案列表失敗（請在 Notion 分享該資料庫給 Integration）:', err.message);
  }
  return projectsCache;
}

// ── 全域錯誤捕捉 ─────────────────────────────────────────
process.on('unhandledRejection', (err) => {
  log('ERROR', 'UnhandledRejection:', err?.message || err);
});

// ── Bot 就緒 ─────────────────────────────────────────────
discord.once(Events.ClientReady, (client) => {
  log('INFO', `Bot 已上線！登入為 ${client.user.tag}`);
});

// ── 偵測 @mention ────────────────────────────────────────
discord.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.mentions.has(discord.user)) return;

  log('INFO', `收到 @mention 來自 ${message.author.tag}`);
  try {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('create_notion_task')
        .setLabel('📝 建立 Notion 任務')
        .setStyle(ButtonStyle.Primary),
    );
    await message.reply({
      content: '你好！請點擊下方按鈕來建立一個 Notion 任務：',
      components: [row],
    });
  } catch (err) {
    log('ERROR', '回覆 @mention 失敗:', err.message);
  }
});

// ── 互動處理中心 ─────────────────────────────────────────
discord.on(Events.InteractionCreate, async (interaction) => {
  const uid = interaction.user.id;
  const tag = interaction.user.tag;

  try {

    // ══════════════════════════════════════════════════════════
    // STEP 1：按鈕「📝 建立 Notion 任務」→ 4 個下拉選單
    // ══════════════════════════════════════════════════════════
    if (interaction.isButton() && interaction.customId === 'create_notion_task') {
      log('INFO', `[${tag}] 點擊「建立 Notion 任務」`);

      // 先 deferReply，避免 Notion API 拖超過 Discord 3 秒 timeout
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      userSelections.set(uid, {
        status: '尚未開始', priority: '中',
        projectId: '', projectName: '',
        dueValue: '__none__',
      });

      const projects = await getProjects();

      // ① 狀態
      const statusMenu = new StringSelectMenuBuilder()
        .setCustomId('select_status')
        .setPlaceholder('📋 狀態（預設：尚未開始）')
        .addOptions([
          { label: '尚未開始', value: '尚未開始', emoji: '⚪', default: true },
          { label: '待討論',   value: '待討論',   emoji: '💬' },
          { label: '擱置',     value: '擱置',     emoji: '⏸️' },
          { label: '進行中',   value: '進行中',   emoji: '🔄' },
          { label: '等待驗收', value: '等待驗收', emoji: '🔍' },
          { label: '已完成',   value: '已完成',   emoji: '✅' },
        ]);

      // ② 優先順序
      const priorityMenu = new StringSelectMenuBuilder()
        .setCustomId('select_priority')
        .setPlaceholder('🔥 優先順序（預設：中）')
        .addOptions([
          { label: '低', value: '低', emoji: '◾' },
          { label: '中', value: '中', emoji: '🔸', default: true },
          { label: '高', value: '高', emoji: '🔥' },
        ]);

      // ③ 截止日期（相對時間）
      const dueDateMenu = new StringSelectMenuBuilder()
        .setCustomId('select_due')
        .setPlaceholder('📅 截止日期（非必填）')
        .addOptions([
          { label: '不設定',  value: '__none__', emoji: '➖', default: true },
          { label: '今天',    value: 'today',    emoji: '📅' },
          { label: '明天',    value: 'tmr',      emoji: '🌅' },
          { label: '3 天後',  value: 'd3',       emoji: '📆' },
          { label: '1 週後',  value: 'w1',       emoji: '🗓️' },
          { label: '2 週後',  value: 'w2',       emoji: '🗓️' },
          { label: '1 個月後', value: 'm1',      emoji: '📆' },
        ]);

      const components = [
        new ActionRowBuilder().addComponents(statusMenu),
        new ActionRowBuilder().addComponents(priorityMenu),
        new ActionRowBuilder().addComponents(dueDateMenu),
      ];

      // ④ 所屬專案（如果有的話）
      if (projects.length > 0) {
        const projectMenu = new StringSelectMenuBuilder()
          .setCustomId('select_project')
          .setPlaceholder('📁 所屬專案（非必填）')
          .addOptions([
            { label: '（不指定專案）', value: '__none__', emoji: '➖' },
            ...projects.map((p) => ({ label: p.name, value: p.id, emoji: '📁' })),
          ]);
        components.push(new ActionRowBuilder().addComponents(projectMenu));
        log('INFO', `顯示 ${projects.length} 個專案選項`);
      } else {
        log('WARN', '無可用專案，跳過專案下拉選單');
      }

      // ⑤ 下一步按鈕
      const nextBtn = new ButtonBuilder()
        .setCustomId('open_task_modal')
        .setLabel('下一步：填寫任務名稱 ➜')
        .setStyle(ButtonStyle.Success);
      components.push(new ActionRowBuilder().addComponents(nextBtn));

      await interaction.editReply({
        content: '**📝 建立任務（第 1 步 / 2）**\n選好後點擊下方按鈕繼續。',
        components,
      });
      return;
    }

    // ══════════════════════════════════════════════════════════
    // 下拉選單：狀態 / 優先順序 / 截止日期 / 專案
    // ══════════════════════════════════════════════════════════
    if (interaction.isStringSelectMenu()) {
      const sel = userSelections.get(uid) || {
        status: '尚未開始', priority: '中',
        projectId: '', projectName: '',
        dueValue: '__none__',
      };
      switch (interaction.customId) {
        case 'select_status':
          sel.status = interaction.values[0];
          break;
        case 'select_priority':
          sel.priority = interaction.values[0];
          break;
        case 'select_due':
          sel.dueValue = interaction.values[0];
          break;
        case 'select_project':
          if (interaction.values[0] === '__none__') {
            sel.projectId = '';
            sel.projectName = '';
          } else {
            sel.projectId   = interaction.values[0];
            sel.projectName = projectsCache.find(p => p.id === sel.projectId)?.name || '';
          }
          break;
      }
      userSelections.set(uid, sel);
      log('INFO', `[${tag}] 選擇 ${interaction.customId} = ${interaction.values[0]}`);
      await interaction.deferUpdate();
      return;
    }

    // ══════════════════════════════════════════════════════════
    // STEP 2：按鈕「下一步」→ Modal（只填任務名稱）
    // ══════════════════════════════════════════════════════════
    if (interaction.isButton() && interaction.customId === 'open_task_modal') {
      log('INFO', `[${tag}] 進入 Step 2（Modal）`);

      const modal = new ModalBuilder()
        .setCustomId('notion_task_modal')
        .setTitle('建立 Notion 任務（第 2 步 / 2）');

      const taskNameInput = new TextInputBuilder()
        .setCustomId('task_name')
        .setLabel('任務名稱 *')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setPlaceholder('請輸入任務名稱');

      modal.addComponents(
        new ActionRowBuilder().addComponents(taskNameInput),
      );

      await interaction.showModal(modal);
      return;
    }

    // ══════════════════════════════════════════════════════════
    // Modal 提交 → 建立 Notion 任務
    // ══════════════════════════════════════════════════════════
    if (interaction.isModalSubmit() && interaction.customId === 'notion_task_modal') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const taskName = interaction.fields.getTextInputValue('task_name').trim();
      log('INFO', `[${tag}] 提交任務：「${taskName}」`);

      const sel = userSelections.get(uid) || {
        status: '尚未開始', priority: '中',
        projectId: '', projectName: '',
        dueValue: '__none__',
      };
      userSelections.delete(uid);

      const statusVal   = sel.status;
      const priorityVal = PRIORITY_MAP[sel.priority] ?? PRIORITY_MAP['中'];
      const dueDateStr  = calcDueDate(sel.dueValue);

      const properties = {
        '任務名稱': { title: [{ text: { content: taskName } }] },
        '狀態':     { status: { name: statusVal } },
        '優先順序': { select: { name: priorityVal } },
        '負責人':   { people: [{ id: HAKU_NOTION_USER_ID }] },
      };

      if (dueDateStr) {
        properties['截止日期'] = { date: { start: dueDateStr } };
        log('INFO', `截止日期：${dueDateStr}`);
      }

      if (sel.projectId) {
        properties['所屬專案'] = { relation: [{ id: sel.projectId }] };
        log('INFO', `所屬專案：${sel.projectName}`);
      }

      log('INFO', '呼叫 Notion API 建立任務...');
      const newPage = await notion.pages.create({
        parent: { database_id: TASKS_DB_ID },
        properties,
      });
      log('INFO', `✅ 任務建立成功：${newPage.url}`);

      const statusEmoji   = { '尚未開始':'⚪','待討論':'💬','擱置':'⏸️','進行中':'🔄','等待驗收':'🔍','已完成':'✅' };
      const priorityEmoji = { '低':'◾️','中':'🔸','高':'🔥' };
      const dueLabel      = { '__none__':'', today:'今天', tmr:'明天', d3:'3天後', w1:'1週後', w2:'2週後', m1:'1個月後' };

      await interaction.editReply({
        content: [
          `✅ **任務已建立成功！**`,
          `📌 **${taskName}**`,
          `${statusEmoji[statusVal] || ''} 狀態：${statusVal}　${priorityEmoji[sel.priority] || ''} 優先順序：${sel.priority}`,
          dueDateStr      ? `📅 截止：${dueDateStr}（${dueLabel[sel.dueValue] || ''}）` : '',
          sel.projectName ? `📁 專案：${sel.projectName}` : '',
          `🔗 [在 Notion 中查看](${newPage.url})`,
        ].filter(Boolean).join('\n'),
      });
      return;
    }

  } catch (err) {
    log('ERROR', `互動失敗 [${interaction.customId ?? interaction.type}]:`, err.message);
    console.error(err);
    try {
      const msg = `❌ 發生錯誤：\`${err.message}\``;
      if (interaction.replied || interaction.deferred) {
        await interaction.editReply({ content: msg });
      } else if (!interaction.isModalSubmit()) {
        await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
      }
    } catch (_) {}
  }
});

// ── 登入 Discord ─────────────────────────────────────────
discord.login(DISCORD_TOKEN).catch((err) => {
  log('ERROR', 'Discord 登入失敗:', err.message);
  process.exit(1);
});