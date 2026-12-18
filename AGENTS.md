# AGENTS.md

## Escopo

Este repositório contém a API da plataforma SysOn/OnTarget. O frontend relacionado fica no repositório irmão `../frontend`.

Antes de alterar comportamento, leia `docs/HANDOFF.md` e o `README.md`. Quando uma mudança afetar contrato HTTP, banco ou autorização, valide também o consumidor correspondente em `../frontend/app/lib/ontarget-api.ts`.

## Stack e comandos

- Node.js 22+, Express 5, Prisma 6 e PostgreSQL.
- Instalação: `npm install`.
- Desenvolvimento: `npm run dev`.
- Testes: `npm test`.
- Gerar Prisma Client: `npm run db:generate`.
- Aplicar migrações existentes: `npm run db:deploy`.
- Criar migração local: `npm run db:migrate`.
- Subir o PostgreSQL local: `npm run db:up`.
- Build usado no Render: `npm run render-build`.

Nunca use `prisma db push` para substituir migrações de produção. Mudanças de schema devem gerar uma nova pasta versionada em `prisma/migrations`.

## Regras de segurança

- Nunca grave ou documente valores reais de senhas, tokens, chaves SIP, URLs de banco com credenciais ou chaves de contas de serviço.
- Credenciais SIP devem permanecer criptografadas; a API nunca deve devolver `passwordEncrypted`.
- A chave `ASTERISK_SIP_DATABASE_ENCRYPTION_KEY` deve ser estável e existir somente no ambiente do backend.
- A autenticação usa cookie de sessão `HttpOnly` e CSRF. Toda mutação autenticada deve manter a proteção de `requireCsrf`.
- O frontend e o backend usam origens distintas em produção. Preserve CORS com origem explícita e cookies com credenciais; não use `*`.
- O Render está atrás de proxy. Preserve `app.set("trust proxy", 1)` para o rate limiter identificar corretamente o cliente.
- Dados do perfil `CLIENT` e `SELLER` devem ser filtrados no backend, nunca apenas na interface.

## Papéis e autorização

- `ADMIN`: administração do sistema e pool de ramais SIP.
- `GESTOR`: visão operacional global, cadastros, importação, indicadores e todos os vendedores.
- `SDR`: fila de atendimento, chamadas, retornos e desfechos.
- `CLIENT`: portal restrito ao próprio `clientId` e gestão dos vendedores daquele cliente.
- `SELLER`: portal do vendedor, restrito ao próprio cliente e aos leads/agendamentos atribuídos a ele.

Não exponha o menu ou endpoint administrativo a um papel que não possua autorização real.

## Modelo correto de vendedores

Esta regra é prioritária e não deve ser reinterpretada:

- Um vendedor é um registro de `User` com `role = SELLER` e `clientId` obrigatório.
- Uma `Store` representa loja/estrutura física; ela não é um vendedor.
- O gestor lista todos os usuários `SELLER`, sem filtro obrigatório de cliente.
- O cliente lista todos os usuários `SELLER` cujo `clientId` seja o da sessão.
- Cadastros feitos pelo gestor e pelo cliente usam a mesma tabela e devem aparecer imediatamente nas duas visões, respeitando o filtro acima.
- O cadastro pede cliente apenas para o gestor; pede opção de vendedor, nome e e-mail para ambos.
- Ao criar, gere senha provisória, envie por e-mail e force a troca no primeiro login.

O código atual em `src/routes/sellers.js` ainda sintetiza `Store` como vendedor legado por meio de `publicLegacySeller`. Isso contradiz o modelo final e está documentado como pendência em `docs/HANDOFF.md`. Não amplie essa compatibilidade sem uma decisão explícita de migração.

## Banco e integridade

- Hierarquia principal: `Client -> Store -> Campaign -> Lead`.
- A associação do vendedor é `User.clientId`; `storeId` é opcional e não transforma loja em vendedor.
- Prefira desativação lógica para entidades com histórico operacional. Exclusão física só deve existir quando as relações e a regra de produto permitirem, com erro claro em caso de bloqueio.
- Operações concorrentes da fila e do pool SIP devem continuar atômicas.
- O salvamento de desfecho com `callId` é idempotente. A mesma chamada só pode gerar uma tentativa; uma repetição do mesmo resultado devolve o estado atual e um resultado diferente deve responder conflito.
- Na primeira e segunda `VOICEMAIL`, preserve a reserva do lead para o mesmo SDR. Na terceira, envie o lead para `LIMBO`, encerre a exclusividade e permita avançar a fila.
- Chamadas avulsas do menu Discador usam `Call.origin = DIALER` e `leadId = null`. Elas registram eventos técnicos, mas nunca criam tentativa, não alteram fila/reserva e não entram na auditoria de leads. Preserve o rótulo `Outros - Discador`.
- O resultado selecionado após uma chamada avulsa pertence a `DialerCallOutcome`, com um registro idempotente por `callId`. Não grave esse resultado em `Attempt`, `Callback`, `Lead` ou `Campaign`.

## Convenções de implementação

- Valide entradas com Zod.
- Use `HttpError` para falhas esperadas e mensagens seguras para o cliente.
- Não coloque regra de acesso somente no frontend.
- Preserve respostas sem segredos e serializadores públicos.
- Ao alterar endpoints, atualize testes e `README.md`/`docs/HANDOFF.md` quando o contrato ou a operação mudarem.
- Não altere arquivos não relacionados e não reverta mudanças do usuário.

## Critérios mínimos de entrega

1. `npm test` deve passar.
2. Migrações novas devem ser revisáveis e reversíveis quando possível.
3. Verifique autorização positiva e negativa dos papéis afetados.
4. Verifique que respostas e logs não exibem credenciais ou telefones completos desnecessariamente.
5. Se o contrato mudou, valide o build do frontend irmão.

