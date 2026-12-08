import { escapeHtml } from './botcore.js';
import { env, maxAdminIds, maxBotName, partnerManagerIds, tgBotName } from './env.js';
import { MaxClient, runMaxPolling, type MaxButton, type MaxUpdate } from './max.js';
import {
  INVITE_PREFIX,
  LINK_PREFIX,
  MAX_LINKS,
  attachReceipt,
  createInvite,
  createLink,
  getPayout,
  inviteState,
  listLinks,
  listPayouts,
  listRefPartners,
  partnerById,
  partnerByMax,
  partnerStats,
  payoutAmountKop,
  pendingPayouts,
  registerPartner,
  requestPayout,
  setPartnerActive,
  settlePayout,
  validInn,
  type Payout,
  type RefPartner
} from './referral.js';

// Отдельный бот MAX для партнёров: регистрация по приглашению, ссылки, статистика и заявки на выплату.
// Всё управление кнопками: нажатие меняет текущее сообщение, новые сообщения приходят только на ввод текста.

const isAdmin = (maxUserId: number) => maxAdminIds.includes(maxUserId);

/** Админ или менеджер: видит меню управления. Выплаты и отключение партнёров — только админ. */
const isStaff = (maxUserId: number) => isAdmin(maxUserId) || partnerManagerIds.includes(maxUserId);

const money = (kop: number) => `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(kop / 100)} ₽`;

const date = (iso: string) => new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });

const partnerBotName = () => env.PARTNER_BOT_USERNAME.replace(/^@/, '');

const minPayoutKop = () => env.PARTNER_MIN_PAYOUT * 100;

type State = { kind: 'inn'; invite: string; name: string } | { kind: 'link' } | { kind: 'payout' } | { kind: 'invite' };

const states = new Map<number, State>();

type View = { text: string; buttons: MaxButton[][] };

const btn = (text: string, payload: string): MaxButton => ({ type: 'callback', text, payload });

const HOME = btn('🏠 Кабинет', 'cabinet');
const CANCEL = btn('✖️ Отмена', 'cancel');
const ADMIN_HOME = btn('🏠 Меню', 'adm_menu');

const maxLink = (code: string) => (maxBotName ? `https://max.ru/${maxBotName}?start=${LINK_PREFIX}${code}` : '');
const tgLink = (code: string) => (tgBotName ? `https://t.me/${tgBotName}?start=${LINK_PREFIX}${code}` : '');

const termsText = () =>
  [
    '<b>Условия партнёрской программы Фреи</b>',
    '',
    `• Вы получаете ${env.PARTNER_SHARE}% от всех оплат приведённых вами пользователей без ограничения по сроку. Процент считается от суммы, которая приходит нам после комиссии ЮKassa.`,
    '• Пользователь закрепляется за вами, если он впервые открыл Фрею по вашей ссылке.',
    `• Деньги становятся доступны к выводу через ${env.PARTNER_HOLD_DAYS} дн. после оплаты.`,
    `• Вывод от ${money(minPayoutKop())} по заявке, переводом по СБП.`,
    '• Партнёр должен быть самозанятым и после каждой выплаты присылать чек из «Мой налог».',
    '• Запрещены спам, обман пользователей и реклама от имени Фреи без согласования. За нарушения доступ отключается.'
  ].join('\n');

const statsLines = (partnerId: number) => {
  const s = partnerStats(partnerId);
  return [
    `👥 Пришло: <b>${s.users}</b> · купили: <b>${s.buyers}</b>`,
    `🧾 Оплат: <b>${s.payments}</b> на <b>${money(s.grossKop)}</b>`,
    `После комиссии ЮKassa: ${money(s.incomeKop)}`,
    `💰 Ваши ${env.PARTNER_SHARE}%: <b>${money(s.earnedKop)}</b>`,
    '',
    `Баланс: <b>${money(s.balanceKop)}</b>`,
    `Доступно к выводу: <b>${money(s.availableKop)}</b>`,
    `Выведено: ${money(s.paidKop)}${s.pendingKop ? ` · в заявке: ${money(s.pendingKop)}` : ''}`
  ];
};

// ——— Экраны партнёра ———

const cabinetView = (partner: RefPartner): View => ({
  text: [
    `<b>Кабинет партнёра</b> · ${escapeHtml(partner.name)}`,
    '',
    ...statsLines(partner.id),
    '',
    `<i>Оплата становится доступна к выводу через ${env.PARTNER_HOLD_DAYS} дн. Вывод от ${money(minPayoutKop())}.</i>`
  ].join('\n'),
  buttons: [
    [btn(`🔗 Мои ссылки · ${listLinks(partner.id).length}`, 'links'), btn('➕ Новая ссылка', 'link_new')],
    [btn('💸 Вывести', 'payout'), btn('🧾 Выплаты', 'payouts')],
    [btn('❓ Как это работает', 'howto'), btn('📄 Условия', 'terms')],
    [btn('🔄 Обновить', 'cabinet')],
    ...(isStaff(partner.maxUserId) ? [[btn('🛠 Админка', 'adm_menu')]] : [])
  ]
});

const howtoText = () =>
  [
    '<b>Как это работает</b>',
    '',
    '1. Нажмите «➕ Новая ссылка» и назовите её — например, по каналу или посту. Под разные площадки удобно делать разные ссылки, чтобы видеть, откуда пришли люди.',
    '2. Скопируйте ссылку кнопкой «📋» и разместите у себя: в посте, описании канала, сторис. Есть вариант для MAX и для Telegram — оба ведут в Фрею и считаются вам.',
    '3. Человек переходит по ссылке и запускает Фрею. Если он открыл её впервые, он навсегда закрепляется за вами.',
    `4. С каждой его оплаты — подписки или разовой покупки — вам начисляется ${env.PARTNER_SHARE}% от суммы после комиссии ЮKassa.`,
    '5. Переходы, новых пользователей, покупки и деньги видно в «🔗 Мои ссылки» и в кабинете — нажмите «🔄 Обновить».',
    `6. Через ${env.PARTNER_HOLD_DAYS} дн. после оплаты деньги можно вывести: «💸 Вывести», от ${money(minPayoutKop())}, переводом по СБП. После выплаты пришлите сюда ссылку на чек из «Мой налог».`
  ].join('\n');

const linksView = (partnerId: number): View => {
  const { links } = partnerStats(partnerId);
  if (!links.length) {
    return { text: 'Ссылок пока нет. Создайте первую — например, под свой канал или пост.', buttons: [[btn('➕ Новая ссылка', 'link_new')], [HOME]] };
  }
  const rows = links.map(
    (item) => `<b>${escapeHtml(item.link.title)}</b>\n${item.clicks} перех. · ${item.users} нов. · ${item.buyers} купили · ваши ${money(item.shareKop)}`
  );
  return {
    text: ['<b>Ваши ссылки</b>\nНажмите на ссылку, чтобы скопировать её и посмотреть подробности.', ...rows].join('\n\n'),
    buttons: [
      ...links.map((item) => [btn(`🔗 ${item.link.title}`.slice(0, 64), `lnk:${item.link.code}`)]),
      [btn('➕ Новая ссылка', 'link_new'), HOME]
    ]
  };
};

const linkView = (partnerId: number, code: string): View | null => {
  const item = partnerStats(partnerId).links.find((l) => l.link.code === code);
  if (!item) return null;
  const urls = [maxLink(code) && `MAX:\n${maxLink(code)}`, tgLink(code) && `Telegram:\n${tgLink(code)}`].filter(Boolean);
  const copy: MaxButton[] = [];
  if (maxLink(code)) copy.push({ type: 'clipboard', text: '📋 Копировать MAX', payload: maxLink(code) });
  if (tgLink(code)) copy.push({ type: 'clipboard', text: '📋 Копировать TG', payload: tgLink(code) });
  return {
    text: [
      `<b>${escapeHtml(item.link.title)}</b>`,
      '',
      ...urls,
      '',
      `Переходы: <b>${item.clicks}</b>`,
      `Новые пользователи: <b>${item.users}</b>`,
      `Купили: <b>${item.buyers}</b> · оплат: <b>${item.payments}</b> на ${money(item.grossKop)}`,
      `Ваши ${env.PARTNER_SHARE}%: <b>${money(item.shareKop)}</b>`
    ].join('\n'),
    buttons: [...(copy.length ? [copy] : []), [btn('« Ссылки', 'links'), HOME]]
  };
};

const statusLabel: Record<Payout['status'], string> = { pending: 'ждёт перевода', paid: 'выплачено', rejected: 'отклонено' };

const payoutLine = (p: Payout) =>
  `№${p.id} · ${date(p.createdAt)} · ${money(p.amountKop)} · ${statusLabel[p.status]}${p.status === 'paid' ? (p.receipt ? ' · чек есть' : ' · ждём чек') : ''}`;

const payoutsText = (partnerId: number) => {
  const list = listPayouts(partnerId);
  if (!list.length) return 'Заявок на выплату ещё не было.';
  return ['<b>Выплаты</b>', ...list.map(payoutLine)].join('\n');
};

const payoutsView = (partnerId: number): View => {
  const needsReceipt = listPayouts(partnerId).some((p) => p.status === 'paid' && !p.receipt);
  return {
    text: payoutsText(partnerId) + (needsReceipt ? '\n\nЧтобы приложить чек, просто пришлите сюда ссылку на него из «Мой налог».' : ''),
    buttons: [[btn('💸 Вывести', 'payout'), HOME]]
  };
};

const lastDetails = (partnerId: number) => listPayouts(partnerId).find((p) => p.status !== 'rejected')?.details ?? null;

const payoutView = (partner: RefPartner): View => {
  if (pendingPayouts().some((p) => p.partnerId === partner.id)) {
    return { text: 'У вас уже есть заявка в обработке. Мы сообщим здесь, когда переведём деньги.', buttons: [[btn('🧾 Выплаты', 'payouts'), HOME]] };
  }
  const amount = payoutAmountKop(partner.id);
  if (amount < minPayoutKop()) {
    return { text: `Доступно к выводу ${money(amount)}. Вывод от ${money(minPayoutKop())}.`, buttons: [[HOME]] };
  }
  states.set(partner.maxUserId, { kind: 'payout' });
  const last = lastDetails(partner.id);
  return {
    text: `К выводу <b>${money(amount)}</b>.\n\nПришлите одной строкой телефон и банк для перевода по СБП, например:\n+7 900 000-00-00, Т-Банк`,
    buttons: [...(last ? [[btn(`✅ Как в прошлый раз: ${last}`.slice(0, 64), 'po_same')]] : []), [CANCEL]]
  };
};

const notifyAdmins = async (client: MaxClient, text: string, buttons: MaxButton[][] = []) => {
  for (const id of maxAdminIds) {
    try {
      await client.send(id, text, buttons);
    } catch (error) {
      console.error('Партнёрский бот: не удалось уведомить админа', id, error instanceof Error ? error.message : error);
    }
  }
};

const payoutButtons = (id: number): MaxButton[][] => [[btn('✅ Выплачено', `po_paid:${id}`), btn('✖️ Отклонить', `po_rej:${id}`)]];

const adminPayoutText = (p: Payout) => {
  const partner = partnerById(p.partnerId);
  return [
    `<b>Заявка на выплату №${p.id}</b>`,
    `Партнёр: ${escapeHtml(partner?.name ?? '?')} (ID ${p.partnerId}), ИНН ${partner?.inn ?? '?'}`,
    `Сумма: <b>${money(p.amountKop)}</b>`,
    `Реквизиты: ${escapeHtml(p.details)}`,
    `Создана: ${date(p.createdAt)}`
  ].join('\n');
};

const submitPayout = async (client: MaxClient, partner: RefPartner, details: string): Promise<View> => {
  const result = requestPayout(partner.id, details);
  if (!result.ok) {
    return {
      text: result.reason === 'pending' ? 'У вас уже есть заявка в обработке.' : `Доступно меньше ${money(minPayoutKop())}.`,
      buttons: [[HOME]]
    };
  }
  await notifyAdmins(client, adminPayoutText(result.payout), payoutButtons(result.payout.id));
  return {
    text: `✅ Заявка №${result.payout.id} на ${money(result.payout.amountKop)} принята.\nРеквизиты: ${escapeHtml(details)}\n\nПереведём в течение нескольких рабочих дней и сообщим здесь.`,
    buttons: [[btn('🧾 Выплаты', 'payouts'), HOME]]
  };
};

// ——— Экраны админа ———

const adminMenuView = (full: boolean): View => {
  const pending = pendingPayouts().length;
  return {
    text: [
      `<b>Партнёрская программа · ${full ? 'админ' : 'менеджер'}</b>`,
      '',
      `Партнёров: ${listRefPartners().length}`,
      ...(full ? [`Заявок на выплату: ${pending}`] : [])
    ].join('\n'),
    buttons: [
      [btn('➕ Пригласить партнёра', 'adm_inv')],
      full ? [btn('👥 Партнёры', 'adm_list'), btn(`💸 Заявки · ${pending}`, 'adm_po')] : [btn('👥 Партнёры', 'adm_list')],
      [btn('👤 Кабинет партнёра', 'adm_me')]
    ]
  };
};

const inviteView = (note: string): View => {
  const code = createInvite(note);
  const name = partnerBotName();
  const url = name ? `https://max.ru/${name}?start=${INVITE_PREFIX}${code}` : `${INVITE_PREFIX}${code}`;
  return {
    text: [`Одноразовое приглашение${note ? ` для «${escapeHtml(note)}»` : ''}:`, '', url, '', 'Перешлите ссылку партнёру. После регистрации она перестанет работать.'].join('\n'),
    buttons: [[{ type: 'clipboard', text: '📋 Копировать ссылку', payload: url }], [btn('➕ Ещё приглашение', 'adm_inv'), ADMIN_HOME]]
  };
};

const partnersView = (): View => {
  const partners = listRefPartners();
  if (!partners.length) return { text: 'Партнёров пока нет.', buttons: [[btn('➕ Пригласить партнёра', 'adm_inv')], [ADMIN_HOME]] };
  let users = 0;
  let gross = 0;
  let earned = 0;
  let paid = 0;
  const rows = partners.map((p) => {
    const s = partnerStats(p.id);
    users += s.users;
    gross += s.grossKop;
    earned += s.earnedKop;
    paid += s.paidKop;
    return `${p.active ? '' : '⛔ '}<b>${escapeHtml(p.name)}</b> · ${s.users} польз. · ${s.buyers} купили · ${money(s.grossKop)} · партнёру ${money(s.earnedKop)} · к выводу ${money(s.availableKop)}`;
  });
  return {
    text: ['<b>Партнёры</b>', ...rows, '', `Итого: ${users} польз. · оплат на ${money(gross)} · начислено ${money(earned)} · выплачено ${money(paid)}`].join('\n'),
    buttons: [...partners.slice(0, 28).map((p) => [btn(`${p.active ? '👤' : '⛔'} ${p.name}`.slice(0, 64), `adm_p:${p.id}`)]), [ADMIN_HOME]]
  };
};

const adminPartnerView = (partner: RefPartner, full: boolean): View => {
  const { links } = partnerStats(partner.id);
  const linkRows = links.map(
    (item) =>
      `• ${escapeHtml(item.link.title)}: ${item.clicks} перех. · ${item.users} нов. · ${item.buyers} купили · ${money(item.grossKop)} · партнёру ${money(item.shareKop)}`
  );
  return {
    text: [
      `<b>${escapeHtml(partner.name)}</b> · ID ${partner.id}${partner.active ? '' : ' · <b>отключён</b>'}`,
      full ? `MAX ID: ${partner.maxUserId} · ИНН ${partner.inn} · с ${date(partner.createdAt)}` : `С ${date(partner.createdAt)}`,
      '',
      ...statsLines(partner.id),
      '',
      `<b>Ссылки</b> (${links.length})`,
      ...(linkRows.length ? linkRows : ['нет']),
      '',
      payoutsText(partner.id)
    ].join('\n'),
    buttons: [
      ...(full ? [[btn(partner.active ? '⛔ Отключить' : '✅ Включить', `${partner.active ? 'adm_off' : 'adm_on'}:${partner.id}`)]] : []),
      [btn('« Партнёры', 'adm_list'), ADMIN_HOME]
    ]
  };
};

const adminPayoutsView = (): View | null => {
  const list = pendingPayouts();
  if (!list.length) return { text: 'Открытых заявок нет.', buttons: [[ADMIN_HOME]] };
  return null;
};

/** Обрабатывает кнопку админа. Возвращает экран, true (сообщения уже отправлены) или null, если кнопка не админская. */
const ADMIN_ONLY = /^(adm_po$|adm_off:|adm_on:|po_paid:|po_rej:)/;

const adminCallback = async (client: MaxClient, adminId: number, payload: string): Promise<View | true | null> => {
  const full = isAdmin(adminId);
  if (!full && ADMIN_ONLY.test(payload)) return { text: 'Это действие доступно только администратору.', buttons: [[ADMIN_HOME]] };
  if (payload === 'adm_menu') return adminMenuView(full);
  if (payload === 'adm_me') {
    const me = partnerByMax(adminId);
    if (me) return cabinetView(me);
    return {
      text: 'Вы пока не партнёр, поэтому кабинета нет. Можно зарегистрироваться самому, как обычный партнёр: увидите всё то же, что и они. Ваши собственные переходы по своим ссылкам не засчитываются.',
      buttons: [[btn('Стать партнёром', 'adm_join')], [ADMIN_HOME]]
    };
  }
  if (payload === 'adm_join') {
    if (partnerByMax(adminId)) return adminCallback(client, adminId, 'adm_me');
    return startInvite(adminId, 'Админ', createInvite('сам админ'));
  }
  if (payload === 'adm_list') return partnersView();
  if (payload === 'adm_inv') {
    states.set(adminId, { kind: 'invite' });
    return { text: 'Кого приглашаем? Напишите имя или канал партнёра — это заметка для вас.', buttons: [[btn('Без заметки', 'adm_inv_go')], [btn('✖️ Отмена', 'adm_menu')]] };
  }
  if (payload === 'adm_inv_go') {
    states.delete(adminId);
    return inviteView('');
  }
  if (payload === 'adm_po') {
    const empty = adminPayoutsView();
    if (empty) return empty;
    for (const p of pendingPayouts()) await client.send(adminId, adminPayoutText(p), payoutButtons(p.id));
    return true;
  }
  const [action, raw] = payload.split(':');
  const id = Number(raw);
  if (!Number.isInteger(id)) return null;
  if (action === 'adm_p') {
    const partner = partnerById(id);
    return partner ? adminPartnerView(partner, full) : partnersView();
  }
  if (action === 'adm_off' || action === 'adm_on') {
    const partner = partnerById(id);
    if (!partner) return partnersView();
    setPartnerActive(id, action === 'adm_on');
    return adminPartnerView({ ...partner, active: action === 'adm_on' }, full);
  }
  if (action === 'po_paid' || action === 'po_rej') {
    const done = settlePayout(id, action === 'po_paid' ? 'paid' : 'rejected');
    if (!done) {
      const p = getPayout(id);
      return { text: p ? `${adminPayoutText(p)}\n\nУже обработана: <b>${statusLabel[p.status]}</b>.` : `Заявки №${id} нет.`, buttons: [[ADMIN_HOME]] };
    }
    const partner = partnerById(done.partnerId);
    if (partner) {
      const view: View =
        done.status === 'paid'
          ? {
              text: `💸 Выплата №${id} на ${money(done.amountKop)} отправлена.\n\nПожалуйста, сформируйте чек в «Мой налог» и пришлите сюда ссылку на него (lknpd.nalog.ru/...).`,
              buttons: [[HOME]]
            }
          : { text: `Заявка №${id} отклонена, сумма вернулась на баланс. Проверьте реквизиты и подайте заявку снова, либо напишите администратору.`, buttons: [[btn('💸 Вывести', 'payout'), HOME]] };
      await client.send(partner.maxUserId, view.text, view.buttons).catch(() => {});
    }
    return { text: `${adminPayoutText(done)}\n\nОтмечено: <b>${statusLabel[done.status]}</b>.`, buttons: [[btn(`💸 Заявки · ${pendingPayouts().length}`, 'adm_po'), ADMIN_HOME]] };
  }
  return null;
};

const adminCommand = (adminId: number, command: string, args: string): View | null => {
  if (command === '/invite') {
    states.delete(adminId);
    return inviteView(args);
  }
  if (command === '/partners') return partnersView();
  if (command === '/payouts' || command === '/admin' || command === '/menu' || command === '/help') return adminMenuView(isAdmin(adminId));
  return null;
};

// ——— Партнёр ———

const NOT_INVITED = 'Партнёрская программа Фреи работает по приглашению. Если вы его получили, откройте бота по ссылке из приглашения.';
const SUSPENDED = 'Доступ к партнёрской программе приостановлен. Свяжитесь с администратором.';

const startInvite = (maxUserId: number, name: string, code: string): View => {
  const state = inviteState(code);
  if (state !== 'ok') {
    return { text: state === 'used' ? 'Это приглашение уже использовано. Попросите у администратора новое.' : 'Приглашение не найдено. Проверьте ссылку.', buttons: [] };
  }
  states.set(maxUserId, { kind: 'inn', invite: code, name });
  return { text: [termsText(), '', 'Чтобы принять условия и зарегистрироваться, пришлите <b>ИНН самозанятого</b> (12 цифр).'].join('\n'), buttons: [] };
};

/** Ответ на текстовое сообщение (не команду). */
const textReply = async (client: MaxClient, maxUserId: number, text: string): Promise<View | null> => {
  const state = states.get(maxUserId);
  if (state?.kind === 'invite' && isStaff(maxUserId)) {
    states.delete(maxUserId);
    return inviteView(text.trim().slice(0, 80));
  }
  if (state?.kind === 'inn') {
    const inn = text.replace(/\D/g, '');
    if (!validInn(inn)) return { text: 'Это не похоже на ИНН физлица: нужно 12 цифр. Проверьте и пришлите ещё раз.', buttons: [] };
    const result = registerPartner({ invite: state.invite, maxUserId, name: state.name, inn });
    states.delete(maxUserId);
    const existing = partnerByMax(maxUserId);
    if (!result.ok) {
      if (existing) return cabinetView(existing);
      return { text: 'Приглашение уже использовано. Попросите у администратора новое.', buttons: [] };
    }
    await notifyAdmins(client, `Новый партнёр: <b>${escapeHtml(result.partner.name)}</b> (ID ${result.partner.id}), ИНН ${inn}.`, [[btn('Открыть', `adm_p:${result.partner.id}`)]]);
    for (const id of partnerManagerIds.filter((m) => !isAdmin(m))) {
      await client.send(id, `Новый партнёр: <b>${escapeHtml(result.partner.name)}</b> (ID ${result.partner.id}).`, [[btn('Открыть', `adm_p:${result.partner.id}`)]]).catch(() => {});
    }
    const cabinet = cabinetView(result.partner);
    return { text: `🎉 Готово, вы партнёр Фреи! Создайте ссылку кнопкой «➕ Новая ссылка» и делитесь ей. Подробности — «❓ Как это работает».\n\n${cabinet.text}`, buttons: cabinet.buttons };
  }
  const partner = partnerByMax(maxUserId);
  if (!partner) return isStaff(maxUserId) ? adminMenuView(isAdmin(maxUserId)) : { text: NOT_INVITED, buttons: [] };
  if (!partner.active) return { text: SUSPENDED, buttons: [] };
  if (state?.kind === 'link') {
    const title = text.trim().slice(0, 40);
    states.delete(maxUserId);
    const link = createLink(partner.id, title);
    if (!link) return { text: `Можно создать не больше ${MAX_LINKS} ссылок.`, buttons: [[HOME]] };
    const view = linkView(partner.id, link.code);
    return view ? { text: `✅ Ссылка готова\n\n${view.text}`, buttons: view.buttons } : cabinetView(partner);
  }
  if (state?.kind === 'payout') {
    const details = text.trim();
    if (details.length < 5) return { text: 'Укажите телефон и банк для СБП, например: +7 900 000-00-00, Т-Банк.', buttons: [[CANCEL]] };
    states.delete(maxUserId);
    return submitPayout(client, partner, details);
  }
  if (/lknpd\.nalog\.ru\//i.test(text)) {
    const url = text.match(/https?:\/\/\S+/)?.[0] ?? text.trim();
    const payout = attachReceipt(partner.id, url);
    if (!payout) return { text: 'Нет выплаты, к которой нужен чек.', buttons: [[HOME]] };
    await notifyAdmins(client, `🧾 Чек по выплате №${payout.id} (${escapeHtml(partner.name)}): ${escapeHtml(url)}`);
    return { text: `Спасибо, чек к выплате №${payout.id} получен.`, buttons: [[HOME]] };
  }
  return cabinetView(partner);
};

const partnerCallback = async (client: MaxClient, partner: RefPartner, payload: string): Promise<View | null> => {
  const id = partner.maxUserId;
  if (payload === 'cancel') {
    states.delete(id);
    return cabinetView(partner);
  }
  if (payload === 'cabinet') return cabinetView(partner);
  if (payload === 'terms') return { text: termsText(), buttons: [[HOME]] };
  if (payload === 'howto') return { text: howtoText(), buttons: [[btn('➕ Новая ссылка', 'link_new'), HOME]] };
  if (payload === 'links') return linksView(partner.id);
  if (payload.startsWith('lnk:')) return linkView(partner.id, payload.slice(4)) ?? linksView(partner.id);
  if (payload === 'payouts') return payoutsView(partner.id);
  if (payload === 'link_new') {
    if (listLinks(partner.id).length >= MAX_LINKS) return { text: `Можно создать не больше ${MAX_LINKS} ссылок.`, buttons: [[HOME]] };
    states.set(id, { kind: 'link' });
    return { text: 'Как назвать ссылку? Например, название канала или поста (до 40 символов).\n\nПросто напишите название сообщением.', buttons: [[CANCEL]] };
  }
  if (payload === 'payout') return payoutView(partner);
  if (payload === 'po_same') {
    const last = lastDetails(partner.id);
    states.delete(id);
    return last ? submitPayout(client, partner, last) : payoutView(partner);
  }
  return null;
};

const senderName = (u?: { first_name?: string; last_name?: string; name?: string }) => [u?.first_name, u?.last_name].filter(Boolean).join(' ') || u?.name || '';

const send = (client: MaxClient, userId: number, view: View | null) => (view ? client.send(userId, view.text, view.buttons) : Promise.resolve(null));

const startView = (maxUserId: number, payload: string, name: string): View => {
  const partner = partnerByMax(maxUserId);
  if (partner) return partner.active ? cabinetView(partner) : { text: SUSPENDED, buttons: [] };
  if (payload.startsWith(INVITE_PREFIX)) return startInvite(maxUserId, name, payload.slice(INVITE_PREFIX.length));
  if (isStaff(maxUserId)) return adminMenuView(isAdmin(maxUserId));
  return { text: NOT_INVITED, buttons: [] };
};

const handleUpdate = async (client: MaxClient, update: MaxUpdate) => {
  if (update.update_type === 'bot_started' && update.user?.user_id) {
    states.delete(update.user.user_id);
    await send(client, update.user.user_id, startView(update.user.user_id, update.payload ?? '', senderName(update.user)));
    return;
  }
  if (update.update_type === 'message_created') {
    const maxUserId = update.message?.sender?.user_id;
    const text = update.message?.body?.text?.trim() ?? '';
    if (!maxUserId || !text) return;
    if (text.startsWith('/')) {
      const [raw, ...rest] = text.split(/\s+/);
      const command = raw.toLowerCase();
      states.delete(maxUserId);
      if (command === '/id') return void (await client.send(maxUserId, `Ваш ID: <code>${maxUserId}</code>`));
      if (isStaff(maxUserId)) {
        const view = adminCommand(maxUserId, command, rest.join(' '));
        if (view && (command !== '/help' || !partnerByMax(maxUserId))) return void (await send(client, maxUserId, view));
      }
      await send(client, maxUserId, startView(maxUserId, command === '/start' ? rest[0] ?? '' : '', senderName(update.message?.sender)));
      return;
    }
    await send(client, maxUserId, await textReply(client, maxUserId, text));
    return;
  }
  if (update.update_type === 'message_callback') {
    const callback = update.callback;
    const maxUserId = callback?.user?.user_id ?? callback?.sender?.user_id;
    if (!callback?.callback_id || !maxUserId) return;
    const payload = callback.payload ?? '';
    let view: View | true | null = null;
    if (isStaff(maxUserId)) view = await adminCallback(client, maxUserId, payload);
    if (view === null) {
      const partner = partnerByMax(maxUserId);
      if (partner?.active) view = await partnerCallback(client, partner, payload);
      else if (partner) view = { text: SUSPENDED, buttons: [] };
    }
    if (view === null || view === true) {
      await client.answerCallback(callback.callback_id);
      return;
    }
    try {
      await client.editByCallback(callback.callback_id, view.text, view.buttons);
    } catch (error) {
      console.error('Партнёрский бот: не удалось обновить сообщение, отправляю новое:', error instanceof Error ? error.message : error);
      await client.answerCallback(callback.callback_id);
      await client.send(maxUserId, view.text, view.buttons);
    }
  }
};

export const runPartnerBot = () => {
  const client = new MaxClient(env.PARTNER_BOT_TOKEN);
  return runMaxPolling(client, 'Партнёрский бот MAX', 'PARTNER_BOT_TOKEN', handleUpdate);
};
