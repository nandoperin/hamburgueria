const db = require('./client');

const STATUS_ENTREGUE = ['paid', 'cash_due', 'printed', 'delivered'];
const STATUS_ATIVO = ['pending', 'awaiting_review', 'paid', 'cash_due', 'printed'];

async function primeira(sql, params = []) {
  const { rows } = await db.query(sql, params);
  return rows[0] || null;
}

async function ping() {
  await db.query('select id from orders limit 1');
  return true;
}

// ----------------------------------------------------------------- settings

async function getSetting(key) {
  const row = await primeira('select value from bot_settings where key = $1', [key]);
  return row?.value ?? null;
}

async function setSetting(key, value) {
  if (value === null) {
    await db.query('delete from bot_settings where key = $1', [key]);
    return;
  }
  await db.query(
    `insert into bot_settings (key, value, updated_at)
     values ($1, $2, now())
     on conflict (key) do update
       set value = excluded.value, updated_at = excluded.updated_at`,
    [key, value]
  );
}

// ------------------------------------------------------------- config editável

async function getConfigDocs() {
  const { rows } = await db.query('select key, doc, updated_at from config_docs');
  return rows;
}

async function setConfigDoc(key, doc, quem = null) {
  return primeira(
    `insert into config_docs (key, doc, updated_by, updated_at)
     values ($1, $2::jsonb, $3, now())
     on conflict (key) do update set
       doc = excluded.doc,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at
     returning *`,
    [key, JSON.stringify(doc), quem]
  );
}

async function registrarHistoricoConfig(key, docAntes, quem = null, resumo = null) {
  await db.query(
    `insert into config_historico (key, doc_antes, mudou_quem, resumo)
     values ($1, $2::jsonb, $3, $4)`,
    [key, JSON.stringify(docAntes), quem, resumo]
  );
}

async function getHistoricoConfig(key, limite = 20) {
  const { rows } = await db.query(
    `select id, key, mudou_em, mudou_quem, resumo
       from config_historico
      where key = $1
      order by mudou_em desc
      limit $2`,
    [key, limite]
  );
  return rows;
}

/**
 * Grava configuração e a versão anterior no mesmo commit.
 *
 * O bloqueio por linha dura somente durante estas duas escritas. Assim, duas
 * instâncias do bot não conseguem registrar como "anterior" uma cópia velha,
 * e uma falha no histórico desfaz também a alteração principal.
 */
async function setConfigDocComHistorico(key, doc, quem = null, resumo = null) {
  const client = await db.connect();
  try {
    await client.query('begin');
    const atual = await client.query(
      'select doc from config_docs where key = $1 for update',
      [key]
    );
    const docAntes = atual.rows[0]?.doc ?? null;
    const salvo = await client.query(
      `insert into config_docs (key, doc, updated_by, updated_at)
       values ($1, $2::jsonb, $3, now())
       on conflict (key) do update set
         doc = excluded.doc,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at
       returning *`,
      [key, JSON.stringify(doc), quem]
    );
    await client.query(
      `insert into config_historico (key, doc_antes, mudou_quem, resumo)
       values ($1, $2::jsonb, $3, $4)`,
      [key, JSON.stringify(docAntes), quem, resumo]
    );
    await client.query('commit');
    return { salvo: salvo.rows[0], anterior: docAntes };
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ------------------------------------------------------- acesso ao painel

async function salvarLinkPainel(tokenHash, phone, expiraEm) {
  return primeira(
    `with limpeza as (
       delete from painel_acessos where expira_em < now() - interval '1 day'
     )
     insert into painel_acessos (token_hash, tipo, phone, expira_em)
     values ($1, 'link', $2, $3)
     returning phone`,
    [tokenHash, phone, expiraEm]
  );
}

/** Queima o link e cria a sessão em uma única instrução atômica. */
async function consumirLinkPainel(linkHash, sessaoHash, sessaoExpiraEm, adminsAtuais) {
  return primeira(
    `with consumido as (
       update painel_acessos
          set usado_em = now()
        where token_hash = $1
          and tipo = 'link'
          and usado_em is null
          and expira_em > now()
        returning phone
     ), autorizado as (
       select phone from consumido where phone = any($4::text[])
     )
     insert into painel_acessos (token_hash, tipo, phone, expira_em)
     select $2, 'sessao', phone, $3 from autorizado
     returning phone`,
    [linkHash, sessaoHash, sessaoExpiraEm, adminsAtuais]
  );
}

async function getSessaoPainel(tokenHash) {
  return primeira(
    `select phone from painel_acessos
      where token_hash = $1
        and tipo = 'sessao'
        and usado_em is null
        and expira_em > now()`,
    [tokenHash]
  );
}

async function revogarAcessoPainel(tokenHash) {
  await db.query(
    'update painel_acessos set usado_em = coalesce(usado_em, now()) where token_hash = $1',
    [tokenHash]
  );
}

async function limparAcessosPainelExpirados() {
  await db.query(
    `delete from painel_acessos
      where expira_em < now() - interval '1 day'`
  );
}

// ------------------------------------------------------------ conversas_log

const LIMITE_CONVERSAS_SALVAS = 15; // dono, 13/12 (era 30)
const LIMITE_CONVERSAS_PAINEL = 10; // dono, 13/12 (era 6)

/**
 * Grava uma conversa encerrada e apaga o que sobrar além das 15 mais
 * recentes. As duas operações num só `await` (sem transação) são aceitáveis
 * aqui: na pior hipótese, uma gravação concorrente atrasa a limpeza por um
 * ciclo — não há corrupção de dado, só uma 31ª linha por um instante.
 */
async function registrarConversa(phone, mensagens) {
  await db.query(
    'insert into conversas_log (phone, mensagens) values ($1, $2::jsonb)',
    [phone, JSON.stringify(mensagens)]
  );
  await db.query(
    `delete from conversas_log
      where id not in (select id from conversas_log order by criada_em desc limit ${LIMITE_CONVERSAS_SALVAS})`
  );
}

/**
 * Grava a conversa ainda em andamento (a cada 10 minutos, pelo fluxo guiado)
 * e devolve o id da linha. Com `id`, atualiza a mesma linha — uma conversa é
 * uma linha, não uma por gravação. Se a linha já saiu do limite de 15, entra
 * de novo.
 */
async function salvarConversaParcial(id, phone, mensagens) {
  if (id) {
    const { rows } = await db.query(
      'update conversas_log set mensagens = $2::jsonb where id = $1 returning id',
      [id, JSON.stringify(mensagens)]
    );
    if (rows[0]) return rows[0].id;
  }
  const { rows } = await db.query(
    'insert into conversas_log (phone, mensagens) values ($1, $2::jsonb) returning id',
    [phone, JSON.stringify(mensagens)]
  );
  await db.query(
    `delete from conversas_log
      where id not in (select id from conversas_log order by criada_em desc limit ${LIMITE_CONVERSAS_SALVAS})`
  );
  return rows[0].id;
}

async function getConversasRecentes() {
  const { rows } = await db.query(
    `select id, phone, criada_em, mensagens
       from conversas_log
      order by criada_em desc
      limit ${LIMITE_CONVERSAS_PAINEL}`
  );
  return rows;
}

// ---------------------------------------------------------------- customers

async function upsertCustomer({ phone, lang, email = null, name = null }) {
  return primeira(
    `insert into customers (phone, lang, email, name, updated_at)
     values ($1, $2, $3, $4, now())
     on conflict (phone) do update set
       lang = excluded.lang,
       email = coalesce(excluded.email, customers.email),
       name = coalesce(excluded.name, customers.name),
       updated_at = excluded.updated_at
     returning *`,
    [phone, lang, email, name]
  );
}

async function getCustomerByPhone(phone) {
  return primeira('select * from customers where phone = $1', [phone]);
}

async function listCustomerEmails() {
  const { rows } = await db.query(
    `select phone, email, lang, created_at
       from customers
      where email is not null`
  );
  return rows;
}

// ------------------------------------------------------------------- orders

async function createOrder({
  customerId,
  phone,
  lang,
  orderType = 'delivery',
  customerName = null,
  items,
  city,
  address,
  subtotal,
  deliveryFee,
  total,
}) {
  return primeira(
    `insert into orders (
       customer_id, phone, lang, order_type, customer_name, items_json,
       city, address, subtotal, delivery_fee, total, status
     ) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, 'pending')
     returning *`,
    [customerId, phone, lang, orderType, customerName, JSON.stringify(items),
      city, address, subtotal, deliveryFee, total]
  );
}

async function getLastDeliveryOrder(phone) {
  return primeira(
    `select city, address, created_at
       from orders
      where phone = $1 and order_type = 'delivery'
      order by created_at desc
      limit 1`,
    [phone]
  );
}

/**
 * Último pedido de entrega **do WhatsApp** que de fato aconteceu — o endereço
 * que o bot reoferece. Pedido do site fica de fora (`excluir`: ids anotados
 * em `pedidos_site`): o site não comprova o telefone, e um pedido com o número
 * de outra pessoa plantaria o endereço que o bot ofereceria a ela (auditoria
 * do food truck, 10/2026).
 */
async function getLastDeliveryOrderDoWhatsapp(phone, excluir = []) {
  return primeira(
    `select id, city, address, created_at
       from orders
      where phone = $1 and order_type = 'delivery'
        and status = any($2::text[])
        and not (id = any($3::bigint[]))
      order by created_at desc
      limit 1`,
    [phone, STATUS_ENTREGUE, excluir]
  );
}

async function getUltimoPedidoFeito(phone) {
  return primeira(
    `select items_json, city, address, order_type, created_at
       from orders
      where phone = $1 and status = any($2::text[])
      order by created_at desc
      limit 1`,
    [phone, STATUS_ENTREGUE]
  );
}

async function getOrder(id) {
  return primeira('select * from orders where id = $1', [id]);
}

async function updateOrderStatus(id, status) {
  return primeira('update orders set status = $2 where id = $1 returning *', [id, status]);
}

async function getNextPrintableOrder() {
  return primeira(
    `select * from orders
      where status = any(array['paid', 'cash_due']::text[])
        and (print_claimed_at is null or print_claimed_at < now() - interval '45 seconds')
      order by created_at asc limit 1`
  );
}

async function markOrderPrinted(id) {
  return updateOrderStatus(id, 'printed');
}

// -------------------------------------------------------- agente de impressão

async function savePrinterPairingCode(codeHash, expiresAt, createdBy) {
  await db.query(
    `insert into printer_pairing_codes (id, code_hash, expires_at, created_at, created_by)
     values (1, $1, $2, now(), $3)
     on conflict (id) do update set
       code_hash = excluded.code_hash,
       expires_at = excluded.expires_at,
       created_at = excluded.created_at,
       created_by = excluded.created_by`,
    [codeHash, expiresAt, createdBy]
  );
}

async function consumePrinterPairingCode(codeHash, device) {
  const client = await db.connect();
  try {
    await client.query('begin');
    const code = await client.query(
      `delete from printer_pairing_codes
        where id = 1 and code_hash = $1 and expires_at > now()
        returning id`,
      [codeHash]
    );
    if (!code.rowCount) {
      await client.query('rollback');
      return null;
    }

    // Um aparelho por vez: impede duplicidade e revoga um celular perdido.
    await client.query(
      `update printer_devices
          set active = false, revoked_at = now()
        where active = true`
    );
    const result = await client.query(
      `insert into printer_devices (id, name, token_hash)
       values ($1, $2, $3)
       returning id, name, created_at`,
      [device.id, device.name, device.tokenHash]
    );
    await client.query('commit');
    return result.rows[0];
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

async function authenticatePrinterDevice(tokenHash) {
  return primeira(
    `update printer_devices
        set last_seen_at = now()
      where token_hash = $1 and active = true
      returning id, name, created_at, last_seen_at`,
    [tokenHash]
  );
}

async function listPrinterDevices() {
  const { rows } = await db.query(
    `select id, name, active, created_at, last_seen_at, revoked_at
       from printer_devices order by created_at desc`
  );
  return rows;
}

async function revokePrinterDevices() {
  const result = await db.query(
    `update printer_devices set active = false, revoked_at = now()
      where active = true`
  );
  await db.query(
    `update orders set print_claim_token_hash = null, print_claim_device = null,
                       print_claimed_at = null
      where status = any(array['paid', 'cash_due']::text[])
        and print_claim_device is not null`
  );
  return result.rowCount;
}

async function claimNextPrintableOrder(deviceId, claimTokenHash) {
  return primeira(
    `with candidato as (
       select id from orders
        where status = any(array['paid', 'cash_due']::text[])
          and (print_claimed_at is null or print_claimed_at < now() - interval '45 seconds')
        order by created_at asc
        for update skip locked
        limit 1
     )
     update orders o
        set print_claim_token_hash = $2,
            print_claim_device = $1,
            print_claimed_at = now()
       from candidato c
      where o.id = c.id
      returning o.*`,
    [deviceId, claimTokenHash]
  );
}

async function completeClaimedPrint(orderId, deviceId, claimTokenHash) {
  return primeira(
    `update orders
        set status = 'printed', print_claim_token_hash = null,
            print_claim_device = null, print_claimed_at = null
      where id = $1 and status = any(array['paid', 'cash_due']::text[])
        and print_claim_device = $2
        and print_claim_token_hash = $3
      returning id, status`,
    [orderId, deviceId, claimTokenHash]
  );
}

async function releaseClaimedPrint(orderId, deviceId, claimTokenHash) {
  return primeira(
    `update orders
        set print_claim_token_hash = null, print_claim_device = null,
            print_claimed_at = null
      where id = $1 and status = any(array['paid', 'cash_due']::text[])
        and print_claim_device = $2
        and print_claim_token_hash = $3
      returning id`,
    [orderId, deviceId, claimTokenHash]
  );
}

/**
 * Devolve a comanda que falhou com espera: `print_claimed_at` no futuro faz a
 * busca (que pula reservas com menos de 45 s) passar para a próxima até lá.
 * Ver services/printretry.js.
 */
async function adiarImpressao(orderId, deviceId, claimTokenHash, segundos) {
  return primeira(
    `update orders
        set print_claim_token_hash = null, print_claim_device = null,
            print_claimed_at = now() + make_interval(secs => $4) - interval '45 seconds'
      where id = $1 and status = any(array['paid', 'cash_due']::text[])
        and print_claim_device = $2
        and print_claim_token_hash = $3
      returning id`,
    [orderId, deviceId, claimTokenHash, segundos]
  );
}

/** A impressora voltou (uma comanda saiu): as que esperavam tentam já. */
async function liberarImpressoesAdiadas() {
  const r = await db.query(
    `update orders set print_claimed_at = null
      where status = any(array['paid', 'cash_due']::text[])
        and print_claim_device is null
        and print_claimed_at is not null`
  );
  return r.rowCount;
}

// ----------------------------------------------------------------- payments

/**
 * Até quando ainda vale cobrar o comprovante de um pedido.
 *
 * Depois disso o assunto é do dono, não do cliente: ele vê o pedido sem print
 * no `!conferir` e decide. Sem este teto, um restart às 23h cobraria de novo
 * todo mundo que pediu desde as 17h.
 */
const JANELA_LEMBRETE_HORAS = 2;

/** Registra cash a cobrar e libera a impressão na mesma transação curta. */
async function createCashPayment({ orderId, amount, changeFor = null }) {
  const client = await db.connect();
  try {
    await client.query('begin');
    const payment = await client.query(
      `insert into payments (order_id, method, amount, status, change_for)
       values ($1, 'cash', $2, 'cash_due', $3) returning *`,
      [orderId, amount, changeFor]
    );
    const order = await client.query(
      `update orders set status = 'cash_due'
        where id = $1 and status = 'pending' returning id`,
      [orderId]
    );
    if (!order.rowCount) throw new Error('pedido não está disponível para cash');
    await client.query('commit');
    return payment.rows[0];
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Zelle: libera a cozinha na confirmação, sem esperar comprovante.
 *
 * `orders.paid` é a fila de preparo, não a prova de que o dinheiro entrou — o
 * pagamento continua `pending` até o dono conferir o banco (`!liberar`).
 *
 * Vale para entrega e retirada desde 13/09. Antes, só a retirada saía na hora:
 * a entrega esperava o print, e o pedido ficava `pending` enquanto o cliente
 * procurava o app do banco. Segurar a cozinha por isso atrasava a venda
 * inteira, e o print nunca foi o que confirma o dinheiro — quem confirma é o
 * dono olhando o extrato, depois.
 *
 * A condição `status = 'pending'` impede liberar o mesmo pedido duas vezes.
 */
async function createZellePayment({ orderId, amount }) {
  const client = await db.connect();
  try {
    await client.query('begin');
    const order = await client.query(
      `update orders set status = 'paid'
        where id = $1 and status = 'pending'
        returning id`,
      [orderId]
    );
    if (!order.rowCount) throw new Error('pedido não está disponível para Zelle');
    const payment = await client.query(
      `insert into payments (order_id, method, amount, status)
       values ($1, 'zelle', $2, 'pending') returning *`,
      [orderId, amount]
    );
    await client.query('commit');
    return payment.rows[0];
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Registra a chegada do comprovante.
 *
 * A comanda já saiu na confirmação (`createZellePayment`), então aqui o que
 * muda é só o pagamento: `awaiting_review`, com a hora em que o print chegou.
 * O dinheiro continua não conferido — quem confere é o dono, com `!liberar`.
 *
 * O `update` em `orders` cobre o pedido antigo que ainda esteja `pending`
 * (criado antes desta mudança, ou cuja liberação falhou): ele sobe junto, em
 * vez de ficar preso esperando um comprovante que já chegou. CTE que altera
 * dados roda mesmo sem ser lida pela consulta principal.
 *
 * Devolve null quando não havia pagamento Zelle esperando print — reenvio da
 * mesma imagem, pedido cancelado, ou dono que já conferiu. O arquivo enviado
 * pelo cliente não é guardado.
 */
async function markProofReceived(orderId) {
  return primeira(
    `with pedido as (
       update orders
          set status = 'paid'
        where id = $1 and status = 'pending'
        returning id
     )
     update payments
        set status = 'awaiting_review', proof_received_at = now()
      where order_id = $1 and method = 'zelle' and status = 'pending'
      returning *`,
    [orderId]
  );
}

async function markReviewReminderSent(orderId) {
  return primeira(
    `update payments
        set status = 'review_reminded'
      where order_id = $1 and status = 'awaiting_review'
      returning *`,
    [orderId]
  );
}

async function approvePayment(orderId, approvedBy) {
  return primeira(
    `update payments
        set status = 'paid', approved_by = $2, approved_at = now(), paid_at = now()
      where order_id = $1
      returning *`,
    [orderId, approvedBy]
  );
}

async function rejectPayment(orderId, reason) {
  return primeira(
    `update payments
        set status = 'rejected', rejected_reason = $2
      where order_id = $1
      returning *`,
    [orderId, reason || null]
  );
}

async function getPaymentByOrderId(orderId) {
  return primeira(
    `select * from payments where order_id = $1 order by id desc limit 1`,
    [orderId]
  );
}

async function getActiveOrderByPhone(phone) {
  return primeira(
    `select * from orders
      where phone = $1 and status = any($2::text[])
      order by id desc limit 1`,
    [phone, STATUS_ATIVO]
  );
}

/** O pedido mais recente do telefone, em qualquer status — para o atendimento humano. */
async function getUltimoPedidoDoTelefone(phone) {
  return primeira(
    `select id, status, total, created_at, customer_name, order_type
       from orders where phone = $1
      order by id desc limit 1`,
    [phone]
  );
}

/**
 * O pedido deste telefone que ainda espera o comprovante do Zelle.
 *
 * Quem define a espera é o **pagamento** (`zelle` ainda `pending`), não o
 * estado do pedido: desde que a comanda passou a sair na confirmação, o pedido
 * já nasce `paid`, e continuar procurando por `pending` faria todo print
 * chegar a lugar nenhum.
 *
 * Cancelado e recusado ficam de fora — comprovante de pedido morto não libera
 * nada — e o dia de ontem também: print antigo não deve casar com o pedido de
 * hoje.
 */
async function getOrderAwaitingProof(phone) {
  return primeira(
    `select o.* from orders o
      where o.phone = $1
        and o.status <> all(array['cancelled', 'rejected']::text[])
        and o.created_at > now() - interval '24 hours'
        and exists (
          select 1 from payments p
           where p.order_id = o.id and p.method = 'zelle' and p.status = 'pending'
        )
      order by o.id desc limit 1`,
    [phone]
  );
}

/**
 * Pedidos cuja comanda já saiu, mas cujo comprovante do Zelle nunca chegou.
 *
 * É a lista que o lembrete cobra. Antes ela era `getStalePendingOrders`:
 * enquanto o print soltava a comanda, "esperando comprovante" e "parado" eram
 * a mesma coisa. Agora nada fica parado — o lanche já está na chapa — e o que
 * falta se mede pelo pagamento, não pelo pedido.
 *
 * Duas bordas: retirada não entra (ali o caixa confere na hora da entrega, e o
 * cliente nunca foi convidado a mandar print) e o pedido velho também não —
 * cobrar o comprovante de um pedido de três horas atrás é conversa que não
 * leva a nada, e depois de um restart cobraria o dia inteiro de uma vez.
 */
async function getOrdersAwaitingProof(minutos) {
  const { rows } = await db.query(
    `select o.* from orders o
      where o.status <> all(array['cancelled', 'rejected']::text[])
        and o.order_type <> 'pickup'
        and o.created_at < now() - ($1 * interval '1 minute')
        and o.created_at > now() - ($2 * interval '1 hour')
        and exists (
          select 1 from payments p
           where p.order_id = o.id and p.method = 'zelle' and p.status = 'pending'
             and p.proof_received_at is null
        )
      order by o.created_at asc`,
    [minutos, JANELA_LEMBRETE_HORAS]
  );
  return rows;
}

/**
 * Zelle das últimas 24 horas ainda não conferidos pelo dono, com ou sem
 * comprovante — a comanda sai na confirmação, então o print deixou de ser
 * condição para o pedido aparecer aqui.
 *
 * A comanda desses pedidos já saiu (`paid`, `printed`, `delivered`) — o que
 * falta é o dono olhar o banco. Pedidos antigos, do tempo em que o comprovante
 * esperava liberação (`awaiting_review`), continuam aparecendo aqui.
 *
 * As 24 horas são decisão do dono: o que não foi conferido no dia não volta
 * no dia seguinte — nem no `!conferir`, nem no `!liberar todos`. Pelo ID
 * (`!liberar 42`, `!recusar 42`) continua valendo a qualquer tempo.
 */
async function getOrdersAwaitingReview() {
  const { rows } = await db.query(
    `select o.*,
            coalesce((
              select jsonb_agg(jsonb_build_object(
                'status', p.status,
                'proof_received_at', p.proof_received_at
              ) order by p.id desc)
              from payments p where p.order_id = o.id
            ), '[]'::jsonb) as payments
       from orders o
      where o.status <> all(array['cancelled', 'rejected']::text[])
        and o.created_at > now() - interval '24 hours'
        and exists (
          select 1 from payments p
           where p.order_id = o.id
             and (
               p.status = any(array['awaiting_review', 'review_reminded']::text[])
               or (p.method = 'zelle' and p.status = 'pending'
                   and o.status = any(array['paid', 'printed', 'delivered']::text[]))
             )
        )
      order by o.created_at asc`
  );
  return rows;
}

/**
 * O pagamento de cada pedido do período — para o relatório e o fechamento
 * separarem cash, Zelle conferido, Zelle a conferir e Zelle recusado.
 */
async function getPagamentosDoPeriodo(from, to) {
  const { rows } = await db.query(
    `select o.id, o.total, o.customer_name, o.status as order_status,
            p.method, p.status as payment_status
       from orders o
       join lateral (
         select method, status from payments
          where order_id = o.id
          order by id desc limit 1
       ) p on true
      where o.created_at >= $1 and o.created_at < $2
        and o.status = any($3::text[])
      order by o.created_at asc`,
    [from, to, [...STATUS_ENTREGUE, 'rejected']]
  );
  return rows;
}

async function getStalePendingOrders(minutos) {
  const { rows } = await db.query(
    `select * from orders
      where status = 'pending'
        and created_at < now() - ($1 * interval '1 minute')
      order by created_at asc`,
    [minutos]
  );
  return rows;
}

// ----------------------------------------------------------------- consumo IA

/** Incremento atômico para duas instâncias nunca sobrescreverem o consumo. */
async function registrarUsoIA({ tokensIn = 0, tokensOut = 0, custoUsd = 0 }) {
  return primeira(
    `insert into ai_usage (dia, chamadas, tokens_in, tokens_out, custo_usd, updated_at)
     values ((now() at time zone 'UTC')::date, 1, $1, $2, $3, now())
     on conflict (dia) do update set
       chamadas = ai_usage.chamadas + 1,
       tokens_in = ai_usage.tokens_in + excluded.tokens_in,
       tokens_out = ai_usage.tokens_out + excluded.tokens_out,
       custo_usd = ai_usage.custo_usd + excluded.custo_usd,
       updated_at = excluded.updated_at
     returning *`,
    [tokensIn, tokensOut, custoUsd]
  );
}

async function getUsoIA(dia = new Date().toISOString().slice(0, 10)) {
  return primeira('select * from ai_usage where dia = $1::date', [dia]);
}

// ----------------------------------------------------- disponibilidade

async function listUnavailableItems() {
  const { rows } = await db.query(
    'select item_id from item_availability where available = false'
  );
  return rows.map((row) => row.item_id);
}

async function setItemAvailability(itemId, available) {
  await db.query(
    `insert into item_availability (item_id, available, updated_at)
     values ($1, $2, now())
     on conflict (item_id) do update set
       available = excluded.available, updated_at = excluded.updated_at`,
    [itemId, available]
  );
}

// ------------------------------------------------------- busca de pedidos

async function getOrdersByPhone(phone, limit = 5) {
  const { rows } = await db.query(
    'select * from orders where phone = $1 order by id desc limit $2',
    [phone, limit]
  );
  return rows;
}

async function getRecentOrders(limit = 10) {
  const { rows } = await db.query('select * from orders order by id desc limit $1', [limit]);
  return rows;
}

// --------------------------------------------------------------- relatórios

async function pedidosPagos(from, to, colunas) {
  const { rows } = await db.query(
    `select ${colunas} from orders
      where created_at >= $1 and created_at < $2
        and status = any($3::text[])`,
    [from, to, STATUS_ENTREGUE]
  );
  return rows;
}

/** Ids dos pedidos que contam no relatório, para separar site × WhatsApp. */
async function getIdsPedidosPagos(from, to) {
  return (await pedidosPagos(from, to, 'id')).map((o) => Number(o.id));
}

async function getReport(from, to) {
  const orders = await pedidosPagos(
    from, to, 'id, total, subtotal, delivery_fee, items_json, status, created_at'
  );
  const revenue = orders.reduce((sum, o) => sum + Number(o.total), 0);
  const deliveryFees = orders.reduce((sum, o) => sum + Number(o.delivery_fee), 0);
  const itemCounts = {};
  for (const order of orders) {
    const items = Array.isArray(order.items_json) ? order.items_json : [];
    for (const item of items) {
      const key = item.name || item.id;
      if (!itemCounts[key]) itemCounts[key] = { name: key, qty: 0, revenue: 0 };
      itemCounts[key].qty += item.qty;
      itemCounts[key].revenue += item.qty * Number(item.price);
    }
  }
  return {
    orderCount: orders.length,
    revenue,
    deliveryFees,
    avgTicket: orders.length ? revenue / orders.length : 0,
    topItems: Object.values(itemCounts).sort((a, b) => b.qty - a.qty).slice(0, 5),
  };
}

async function getRevenueByDay(from, to, tz = 'America/New_York') {
  const orders = await pedidosPagos(from, to, 'total, created_at');
  // O dia do relógio da loja, não o do UTC: pedido das 21h entrava no dia
  // seguinte, e o filtro por data mostraria "ontem" com a data de hoje.
  const diaLocal = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const byDay = {};
  for (const order of orders) {
    const day = diaLocal.format(new Date(order.created_at));
    if (!byDay[day]) byDay[day] = { day, count: 0, revenue: 0 };
    byDay[day].count += 1;
    byDay[day].revenue += Number(order.total);
  }
  return Object.values(byDay).sort((a, b) => a.day.localeCompare(b.day));
}

async function getReportByCity(from, to) {
  const orders = await pedidosPagos(from, to, 'city, order_type, total, delivery_fee');
  const porCidade = {};
  for (const o of orders) {
    const chave = o.order_type === 'pickup' ? '(retirada)' : o.city || '(sem cidade)';
    if (!porCidade[chave]) porCidade[chave] = { cidade: chave, pedidos: 0, receita: 0, taxas: 0 };
    porCidade[chave].pedidos += 1;
    porCidade[chave].receita += Number(o.total);
    porCidade[chave].taxas += Number(o.delivery_fee);
  }
  return Object.values(porCidade).sort((a, b) => b.receita - a.receita);
}

// A lista uma a uma vai para o celular do dono: teto para um ano de entregas
// não virar uma página impossível de rolar. Os totais contam todas.
const LISTA_ENTREGAS_MAX = 1000;

/**
 * Entregas do período: quantas, quanto, por cidade e uma a uma.
 *
 * Só pedido confirmado (os mesmos status do resto do relatório). O valor de
 * cada entrega vem em duas contas — a taxa de entrega e o total do pedido —,
 * porque servem a perguntas diferentes: quanto pagar ao entregador e quanto
 * as entregas venderam.
 */
async function getReportEntregas(from, to) {
  const { rows } = await db.query(
    `select id, created_at, city, delivery_fee, total
       from orders
      where order_type = 'delivery'
        and created_at >= $1 and created_at < $2
        and status = any($3::text[])
      order by created_at asc, id asc`,
    [from, to, STATUS_ENTREGUE]
  );

  const porCidade = {};
  let valorTotal = 0;
  let taxas = 0;
  for (const o of rows) {
    const cidade = o.city || '(sem cidade)';
    if (!porCidade[cidade]) porCidade[cidade] = { cidade, entregas: 0, taxas: 0, total: 0 };
    porCidade[cidade].entregas += 1;
    porCidade[cidade].taxas += Number(o.delivery_fee);
    porCidade[cidade].total += Number(o.total);
    valorTotal += Number(o.total);
    taxas += Number(o.delivery_fee);
  }

  return {
    resumo: { entregas: rows.length, valorTotal, taxas },
    porCidade: Object.values(porCidade).sort((a, b) => b.entregas - a.entregas || b.total - a.total),
    // Data em ISO: o Safari do iPhone não lê o formato que o Postgres devolve.
    lista: rows.slice(0, LISTA_ENTREGAS_MAX).map((o) => ({
      id: o.id,
      quando: new Date(o.created_at).toISOString(),
      cidade: o.city || '(sem cidade)',
      taxa: Number(o.delivery_fee),
      total: Number(o.total),
    })),
    listaTruncada: rows.length > LISTA_ENTREGAS_MAX,
  };
}

// A lista detalhada vai para o celular do dono. O teto evita que uma consulta
// acidental de muitos meses produza uma página impossível de usar; o total e a
// quantidade continuam contando todos os pagamentos do período.
const LISTA_ZELLE_MAX = 1000;

/**
 * Zelle registrado nos pedidos confirmados do período, para conciliação.
 *
 * A conferência é feita contra o extrato do banco, então entram também os
 * pagamentos ainda `pending` ou `awaiting_review`. O critério é o cliente ter
 * escolhido Zelle e o pedido ter sido confirmado; pedidos recusados ou
 * cancelados não aparecem como recebimento.
 *
 * O pagamento mais recente por pedido mantém uma linha por venda mesmo se uma
 * base antiga tiver mais de um registro. A consulta começa pelo intervalo e
 * status de `orders`, cobertos pelo índice existente, e encontra o pagamento
 * pelo índice de `payments(order_id)`.
 */
async function getReportZelle(from, to) {
  const { rows } = await db.query(
    `select o.id, o.created_at, o.phone, o.customer_name, o.address, o.city,
            p.amount
       from orders o
       join lateral (
         select amount, method
           from payments
          where order_id = o.id
          order by id desc
          limit 1
       ) p on p.method = 'zelle'
      where o.created_at >= $1 and o.created_at < $2
        and o.status = any($3::text[])
      order by o.created_at asc, o.id asc`,
    [from, to, STATUS_ENTREGUE]
  );

  return {
    resumo: {
      pagamentos: rows.length,
      valorTotal: rows.reduce((soma, p) => soma + Number(p.amount), 0),
    },
    lista: rows.slice(0, LISTA_ZELLE_MAX).map((p) => ({
      id: p.id,
      quando: new Date(p.created_at).toISOString(),
      valor: Number(p.amount),
      telefone: p.phone,
      nome: p.customer_name || '',
      endereco: p.address || '',
      cidade: p.city || '',
    })),
    listaTruncada: rows.length > LISTA_ZELLE_MAX,
  };
}

async function getReportByHour(from, to, tz = 'America/New_York') {
  const orders = await pedidosPagos(from, to, 'created_at, total');
  const horas = Array.from({ length: 24 }, (_, h) => ({ hora: h, pedidos: 0, receita: 0 }));
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false });
  for (const o of orders) {
    const h = Number(fmt.format(new Date(o.created_at))) % 24;
    horas[h].pedidos += 1;
    horas[h].receita += Number(o.total);
  }
  return horas;
}

async function getReportClientes(from, to) {
  const orders = await pedidosPagos(from, to, 'phone, customer_name, total, created_at');
  const porFone = {};
  for (const o of orders) {
    if (!porFone[o.phone]) {
      porFone[o.phone] = { phone: o.phone, nome: o.customer_name, pedidos: 0, total: 0 };
    }
    porFone[o.phone].pedidos += 1;
    porFone[o.phone].total += Number(o.total);
    if (o.customer_name) porFone[o.phone].nome = o.customer_name;
  }
  const todos = Object.values(porFone).sort((a, b) => b.total - a.total);
  return {
    total: todos.length,
    recorrentes: todos.filter((c) => c.pedidos > 1).length,
    top: todos.slice(0, 10),
  };
}

async function getPendingOrders() {
  const { rows } = await db.query(
    `select * from orders where status = any($1::text[]) order by created_at asc`,
    [['paid', 'cash_due', 'printed']]
  );
  return rows;
}

async function getUnprintedPaidOrders() {
  const { rows } = await db.query(
    `select o.*,
            coalesce((
              select jsonb_agg(jsonb_build_object('paid_at', p.paid_at, 'status', p.status,
                                                  'proof_received_at', p.proof_received_at)
                               order by p.id desc)
              from payments p where p.order_id = o.id
            ), '[]'::jsonb) as payments
       from orders o
      where o.status = any(array['paid', 'cash_due']::text[])
      order by o.created_at asc`
  );
  return rows;
}

// ---------------------------------------------------------------- retenção

/**
 * Apaga pedidos (e os pagamentos deles) criados entre `desde` e `ate`.
 * Um comando só: os dois DELETE vão juntos ou nenhum vai. Em lotes de
 * `limite` para nunca segurar o banco muito tempo.
 */
async function apagarPedidosAntigos(desde, ate, limite = 500) {
  const row = await primeira(
    `with alvo as (
       select id from orders
        where created_at >= $1 and created_at < $2
        order by id
        limit $3
     ),
     pag as (delete from payments where order_id in (select id from alvo) returning 1),
     ped as (delete from orders where id in (select id from alvo) returning 1)
     select (select count(*) from ped)::int as pedidos,
            (select count(*) from pag)::int as pagamentos`,
    [desde, ate, limite]
  );
  return { pedidos: row?.pedidos || 0, pagamentos: row?.pagamentos || 0 };
}

// --------------------------------------------------------------- item_fotos

async function getFotos() {
  const { rows } = await db.query('select item_id, versao from item_fotos');
  return rows;
}

async function getFoto(itemId, coluna) {
  const campo = coluna === 'grande' ? 'grande' : 'pequena';
  const row = await primeira(`select ${campo} as foto from item_fotos where item_id = $1`, [itemId]);
  return row?.foto || null;
}

async function salvarFoto({ itemId, versao, grande, pequena }) {
  await db.query(
    `insert into item_fotos (item_id, versao, grande, pequena) values ($1, $2, $3, $4)
     on conflict (item_id) do update
       set versao = excluded.versao, grande = excluded.grande, pequena = excluded.pequena, criada_em = now()`,
    [itemId, versao, grande, pequena]
  );
}

async function apagarFoto(itemId) {
  await db.query('delete from item_fotos where item_id = $1', [itemId]);
}

module.exports = {
  getFotos,
  getFoto,
  salvarFoto,
  apagarFoto,
  apagarPedidosAntigos,
  ping,
  getSetting,
  setSetting,
  getConfigDocs,
  setConfigDoc,
  setConfigDocComHistorico,
  registrarHistoricoConfig,
  getHistoricoConfig,
  salvarLinkPainel,
  consumirLinkPainel,
  getSessaoPainel,
  revogarAcessoPainel,
  limparAcessosPainelExpirados,
  registrarConversa,
  salvarConversaParcial,
  getConversasRecentes,
  upsertCustomer,
  getCustomerByPhone,
  listCustomerEmails,
  createOrder,
  getOrder,
  getLastDeliveryOrder,
  getLastDeliveryOrderDoWhatsapp,
  getUltimoPedidoFeito,
  updateOrderStatus,
  getNextPrintableOrder,
  markOrderPrinted,
  savePrinterPairingCode,
  consumePrinterPairingCode,
  authenticatePrinterDevice,
  listPrinterDevices,
  revokePrinterDevices,
  claimNextPrintableOrder,
  completeClaimedPrint,
  releaseClaimedPrint,
  adiarImpressao,
  liberarImpressoesAdiadas,
  createCashPayment,
  createZellePayment,
  markProofReceived,
  markReviewReminderSent,
  approvePayment,
  rejectPayment,
  getPaymentByOrderId,
  getActiveOrderByPhone,
  getOrderAwaitingProof,
  getOrdersAwaitingReview,
  getPagamentosDoPeriodo,
  getUltimoPedidoDoTelefone,
  getStalePendingOrders,
  getOrdersAwaitingProof,
  registrarUsoIA,
  getUsoIA,
  listUnavailableItems,
  setItemAvailability,
  getOrdersByPhone,
  getRecentOrders,
  getReport,
  getIdsPedidosPagos,
  getRevenueByDay,
  getReportByCity,
  getReportByHour,
  getReportEntregas,
  getReportZelle,
  getReportClientes,
  getPendingOrders,
  getUnprintedPaidOrders,
};
