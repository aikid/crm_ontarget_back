# Handoff técnico — backend SysOn/OnTarget

Atualizado e conferido com o código em 18/12/2026.

## 1. Objetivo do produto

A SysOn/OnTarget é uma plataforma de operação comercial automotiva com:

- gestão de clientes, lojas, campanhas, usuários e vendedores;
- importação de leads por arquivo ou Google Sheets;
- fila FIFO e atendimento de SDR;
- telefonia Asterisk/ARI com OverTele, mantendo 3CX temporariamente como legado;
- auditoria de chamadas;
- indicadores operacionais para o gestor;
- portal do cliente e portal do vendedor.

Este documento registra o estado técnico e as decisões funcionais que precisam sobreviver à troca de desenvolvedor ou de conversa.

## 2. Repositórios e deploy

- Este diretório é o backend (`master`), implantado no Render.
- O frontend é outro repositório em `../frontend` (`main`), implantado na Vercel.
- A pasta pai `ontarget` não é um repositório Git; commits e pushes devem ser feitos separadamente em `backend` e `frontend`.
- API local: `http://localhost:3333`.
- O frontend usa `NEXT_PUBLIC_API_URL`; sem valor, atualmente assume `https://crm-ontarget-back.onrender.com`.

Fluxo mínimo de publicação do backend:

```bash
npm install
npm test
npm run render-build
```

O `render-build` executa `prisma generate` e `prisma migrate deploy`. Confirme disponibilidade e cota do PostgreSQL antes do deploy; o projeto já encontrou indisponibilidade por cota excedida no Neon.

## 3. Arquitetura

- Entrada HTTP: `src/app.js` e `src/server.js`.
- Configuração: `src/config/env.js`.
- Rotas: `src/routes`.
- Autenticação e acesso: `src/auth` e `src/middleware`.
- Regras de negócio: `src/services`.
- Telefonia Asterisk: `src/services/asterisk`.
- Schema e migrações: `prisma/schema.prisma` e `prisma/migrations`.
- Testes Node: `test/*.test.js`.

Entidades principais: `Client`, `Store`, `User`, `Campaign`, `Lead`, `Attempt`, `Callback`, `Appointment`, `Qualification`, `Audit`, `Call`, `CallEvent`, `CallRecording`, `SipAccount` e entidades de autenticação/importação.

## 4. Autenticação e papéis

A autenticação usa sessão opaca persistida no PostgreSQL, cookie `HttpOnly` e token CSRF. O logout apaga a sessão e libera leads reservados pelo usuário.

| Papel | Regra principal |
|---|---|
| `ADMIN` | Administração do sistema e ramais SIP. |
| `GESTOR` | Acesso operacional global e cadastros. |
| `SDR` | Fila, chamada, retornos e registro de desfecho. |
| `CLIENT` | Somente dados do `clientId` da sessão. |
| `SELLER` | Mesmo cliente e somente leads/agendamentos atribuídos ao seu nome. |

O servidor usa `app.set("trust proxy", 1)`. Isso é necessário no Render para o `express-rate-limit` interpretar `X-Forwarded-For` corretamente.

## 5. Decisão definitiva sobre vendedores

### Regra desejada

Vendedor é usuário, não loja:

- tabela/modelo: `User`;
- papel: `SELLER`;
- vínculo: `User.clientId`;
- campos de cadastro: cliente (somente quando o gestor cria), opção de vendedor, nome e e-mail;
- a opção `Todos` deve existir e pode ser padrão;
- a senha provisória é enviada por e-mail e `mustChangePassword` força a troca no primeiro login;
- gestor vê todos os vendedores, independentemente de cliente;
- cliente vê todos e somente os vendedores ligados ao seu `clientId`;
- o mesmo vendedor criado em qualquer uma das duas interfaces precisa aparecer na outra.

### Problema conhecido e prioridade imediata

`src/routes/sellers.js` ainda consulta simultaneamente `User(role=SELLER)` e `Store`, convertendo lojas sem usuário em vendedores por `publicLegacySeller`. Esse fallback foi criado para compatibilidade, mas hoje produz dados incorretos no Portal do Cliente e mistura os conceitos de loja e vendedor.

Próximo passo recomendado:

1. Levantar quais registros de `Store` representam lojas reais e quais foram usados historicamente como vendedores.
2. Migrar apenas vendedores reais para `User(role=SELLER)` com `clientId` correto; não inventar e-mail.
3. Remover `publicLegacySeller` e a consulta de `Store` da listagem `/api/sellers`.
4. Fazer `GET /api/sellers` retornar todos os `User(role=SELLER)` para `GESTOR` e filtrar pelo `clientId` da sessão para `CLIENT`.
5. Adicionar testes de integração cobrindo criação cruzada gestor/cliente e isolamento entre clientes.

Não corrija a tela apenas filtrando nomes no frontend: a fonte deve ser única e correta no backend.

## 6. Pool de ramais SIP

O pool está em `SipAccount` com ramal, senha criptografada, e-mail/usuário opcional e `isAssigned`.

- A administração é exclusiva de `ADMIN` em `/api/system/sip-accounts`.
- Senhas nunca são retornadas pela API.
- `ASTERISK_DATABASE_ACCOUNTS_ENABLED=false` mantém o JSON legado como fonte.
- Com a flag `true`, a criação de SDR tenta reservar atomicamente o primeiro ramal livre.
- Falta de ramal não deve cancelar o cadastro do SDR; a resposta informa pendência para a interface avisar.
- Gere a chave com `npm run sip:key` e mantenha-a estável.
- Importe o JSON legado uma vez com `npm run sip:import-env` antes de ativar o modo de banco.

Nunca versionar valores de:

- `ASTERISK_SIP_DATABASE_ENCRYPTION_KEY`;
- `ASTERISK_SIP_ACCOUNTS_JSON`;
- senhas SIP/ARI/3CX;
- `DATABASE_URL`, SMTP, tokens de auditoria ou JSON da conta Google.

Credenciais SIP já apareceram em uma conversa de desenvolvimento. Elas devem ser consideradas expostas e rotacionadas antes de compartilhar o histórico.

## 7. Telefonia e regras de UX dependentes do backend

- Asterisk/ARI + OverTele é o caminho atual; 3CX permanece como legado temporário.
- A OverTele exige originação no formato `0 + DDD + número`. O banco continua armazenando o destino canônico em E.164 (`55 + DDD + número`), e `call-engine.js` converte somente ao montar o endpoint PJSIP.
- O destino da chamada vem do lead reservado no servidor, nunca do navegador.
- `POST /api/telephony/asterisk/calls` exige `Idempotency-Key`.
- O discador avulso usa `POST /api/telephony/asterisk/dialer/calls`, é exclusivo de `SDR` e não aceita `leadId`: recebe somente o telefone com DDD. A chamada fica com `Call.origin = DIALER`, `leadId = null`, não cria tentativa e deve ser identificada como `Outros - Discador`.
- Ligações do discador registram `CallEvent` normalmente, mas ficam fora da integração de auditoria de leads.
- O desfecho manual do discador é persistido em `DialerCallOutcome` pelo endpoint `POST /api/telephony/asterisk/dialer/calls/:callId/outcome`. Ele reutiliza os nomes de resultado da operação, mas nunca cria `Attempt`, callback operacional ou mudança em lead/fila. O registro é único e idempotente por chamada.
- `SCHEDULED` exige data e período e aceita vendedor responsável opcional. Na operação SDR cria ou atualiza o `Appointment` do lead; no Discador os campos ficam exclusivamente em `DialerCallOutcome`, sem criar agendamento de lead.
- O botão de encerrar deve ficar indisponível ao SDR antes de a chamada ser atendida, quando o estado técnico permitir essa distinção.
- Os campos de desfecho devem ser liberados quando a chamada terminar. Não manter contador artificial de 10 segundos após o término.
- Se o provedor distinguir de forma confiável caixa postal de simples não atendimento, a interface pode apresentar somente “Caixa Postal”. Sem esse sinal confiável, não tratar automaticamente todo `NO_ANSWER` como `VOICEMAIL`.

## 8. Regras funcionais já acordadas

- Ao trocar de campanha na operação SDR: liberar o lead anterior e reservar/carregar o lead da campanha atual.
- A reserva operacional de 15 minutos e a atribuição do lead são estados distintos. Após `NO_ANSWER` ou `VOICEMAIL`, o lead fica exclusivo para o SDR por três dias; uma nova tentativa sem contato soma mais três dias. Vencido o prazo, volta à fila geral. A terceira tentativa sem contato envia o lead para `LIMBO` definitivamente.
- Ao registrar `VOICEMAIL` na primeira ou segunda tentativa, preservar a reserva operacional do mesmo lead para que o SDR possa ligar novamente sem recarregar a fila. Somente a terceira tentativa libera o lead atual, envia-o para `LIMBO` e permite carregar o próximo.
- O salvamento de desfecho com `callId` é idempotente: repetir o mesmo resultado para a mesma chamada não cria outra tentativa, inclusive quando a primeira resposta HTTP não chega ao navegador.
- Campos de veículo de interesse e observações dependem do desfecho; não devem aparecer indiscriminadamente. Em “Retornar”, o campo essencial é data/hora. “Sem interesse” e “Limbo” não devem exigir veículo.
- A criação de campanha não precisa oferecer status inativo; desativação faz sentido na edição. Campanhas inativas não aparecem aos SDRs.
- Excluir o campo vendedor do cadastro de campanha não remove vínculos de vendedor existentes; o vínculo é tratado em fluxo próprio.
- Paliativo vigente: se uma campanha for criada sem `storeId`, o backend reutiliza a primeira loja ativa do cliente. Se não houver loja, mas existir um `User(role=SELLER)` ativo, cria uma `Store` de compatibilidade vinculada a esse vendedor e usa essa estrutura na campanha. Sem loja e sem vendedor ativo, a API responde HTTP 409. Remover esse paliativo quando campanhas deixarem de exigir `Store` ou quando o cadastro de lojas estiver explícito novamente.
- Exibir início e término/validade da campanha na operação quando útil.
- Portal do Cliente deve consultar dados por campanha, mostrar carregamento durante a troca e nunca misturar campanhas.
- Relatórios do cliente devem exibir somente casos auditados; a aba “Todos os leads” deve permanecer removida.
- No detalhe do lead do Portal do Cliente, mostrar somente o resumo da auditoria, sem o histórico operacional completo.
- Configurações de telefonia/ramais são exclusivas do `ADMIN`.
- Exclusão e desativação são ações diferentes. Se exclusão física for bloqueada por vínculos, a API deve responder com motivo claro; não falhar silenciosamente.

## 9. Variáveis de ambiente

Veja `src/config/env.js` para a lista completa. Grupos principais:

- aplicação/banco: `DATABASE_URL`, `PORT`, `NODE_ENV`, `PUBLIC_BASE_URL`, `FRONTEND_URL`;
- sessão: `SESSION_COOKIE_*`, `SESSION_TTL_HOURS`;
- e-mail: `SMTP_*`, `PASSWORD_RESET_*`;
- planilhas/auditoria: `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON`, `AUDIT_INTEGRATION_TOKEN`;
- Asterisk/ARI/SIP: `ASTERISK_*`, `ARI_*`, `OVERTELE_TRUNK_NAME`, tempos e retenção;
- legado 3CX: `CX3_*`.

Para Vercel + Render, normalmente são necessários:

```env
FRONTEND_URL=https://dominio-do-frontend
SESSION_COOKIE_SAME_SITE=none
SESSION_COOKIE_SECURE=true
SESSION_COOKIE_PARTITIONED=true
```

Use origens exatas e nunca `*` porque as requisições incluem cookies.

## 10. Dívidas e riscos conhecidos

1. Corrigir definitivamente a listagem de vendedores descrita na seção 5.
2. Cobrir a rota de vendedores com testes de integração por papel e cliente.
3. Confirmar que todos os fluxos de exclusão exibem erro de integridade em vez de parecer que “não aconteceu nada”.
4. Manter o Neon/fornecedor de PostgreSQL com cota disponível; quando a cota estoura, Prisma falha em qualquer consulta, inclusive varredura de chamadas.
5. Remover 3CX somente após validar Asterisk ponta a ponta em produção.
6. Revisar periodicamente retenção e acesso às gravações; apenas gestor pode ouvi-las.
7. A suíte de integração ainda não é hermética: quando executada integralmente contra o banco local persistente, pode falhar por rate limit HTTP 429 entre logins e por fixtures antigas incompatíveis com a hierarquia atual. Execute primeiro o teste relacionado isoladamente e não reduza a proteção de produção para acomodar testes.
8. O monitoramento ampliado solicitado para executar verificações do sistema por volta das 8h e enviar alerta por e-mail ainda não foi implementado. O `/health` atual cobre configuração básica e Asterisk, mas não simula os principais fluxos autenticados.

## 11. Estado verificado em 17/12/2026

- `master` estava limpo, sincronizado com `origin/master` e com as migrações versionadas.
- A regra de exclusividade do lead por três dias e a terceira caixa postal em `LIMBO` está implementada em `lead-assignment.js`, `sdr-queue.js` e `routes/leads.js`.
- O desfecho por `callId` está idempotente. O teste específico de repetição da mesma chamada passou isoladamente.
- A listagem de vendedores ainda mantém `publicLegacySeller` em `routes/sellers.js`; portanto, a dívida da seção 5 continua vigente.
- Não existe rotina de alerta diário por e-mail além do endpoint `/health`.
- Os últimos testes do frontend relacionados a esta integração passaram em lint e build/test.
- O modelo `Call` permite `leadId` nulo exclusivamente para chamadas `origin = DIALER`; a migração `20261217120000_add_sdr_dialer` precisa ser aplicada antes do backend novo receber tráfego.
- A migration incremental `20261217150000_add_dialer_call_outcomes` cria `DialerCallOutcome`, tabela independente de tentativas para classificar cada chamada avulsa.

## 12. Validação antes de entregar

```bash
npm install
npm run db:generate
npm test
```

Para mudanças de dados, testar ainda:

- migração em banco descartável;
- autorização de cada papel afetado;
- isolamento entre dois clientes distintos;
- ausência de segredos nas respostas e logs;
- contrato consumido pelo frontend.


### Validação de DDD

O Discador aceita DDD e número com ou sem o DDI +55 e bloqueia DDDs inexistentes. A API verifica os códigos da Anatel na importação e antes das chamadas de leads e avulsas. Um número nacional de 10 ou 11 dígitos iniciado por 55 mantém o DDD 55. A validação não compara a região com a campanha nem verifica se a linha está ativa.
