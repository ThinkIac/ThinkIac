
## Event delegation

The host maintains a frozen chain of caller, provider, event and operation
frames for in-process bus delivery. The chain follows asynchronous work and
survives switching to the provider's package identity. Payload and request
options cannot supply frames.

With delivery governance active, a nested cross-package delivery checks its
immediate caller and every upstream package caller for the destination and
operation. A direct receipt never covers delegated delivery. Version 3 package
receipts bind the delegation chain alongside the existing delivery fields.
Version 1/2 receipts never authorize new deliveries: they remain available
for consultation and revocation, but a new delivery needs a version 3 receipt
(or an install-manifest approval or a host grant). A handler's flow ID is
available for tracing and cannot authorize nested delivery. Delegated approval
supports once and package scopes. Audit entries contain the host chain and the
existing payload hash.

Without delivery governance, nested requests, notifications and transformations
also check upstream callers' event authority according to their manifest modes.
The provider executes as its owner.

Autoridade estrita com governança ligada (Fase 2, #81): com a governança
ativa, a entrega de um evento precisa passar nos dois portões — a aprovação
da governança (recibo v3, aprovação de instalação ou grant do host) e a
autoridade do manifesto (`AccessController.enforce`, em `EventBus.enforce`,
para o chamador e para cada chamador delegado a montante). Uma negação do
manifesto veta a entrega mesmo com aprovação da governança (erro
`AUTHORITY_DENIED`, com a decisão anexada), antes de qualquer prompt. O veto
não é silencioso: `enforce` registra a decisão — permitida ou negada, com
chamador, evento, operação, modo do manifesto e motivo, sem payload — no
relatório de autoridade (`container.authority.report(pacote).operations`;
negações também em `.violations`).

The isolated executor associates child-to-host events and capability requests
with an active host invocation. The host restores the invocation's original
authority before running the mediator. Concurrent invocations have separate
contexts, and the mediator rejects requests from completed, cancelled or
expired invocations. Capability providers apply their own surface permissions.

## Aprovações sem vínculo com o executável

Uma alteração no manifesto não representa os bytes executados. Enquanto o
carregador não apresentar a identidade verificável da geração em execução, a
origem consta como `unverified`. Desde a Fase 2 (#81), uma resposta positiva
do prompt pode valer para entregas futuras — mas só com recibo v3 amarrado à
identidade verificável da execução (`executionIdentity`) e ao hash do
manifesto: origem `unverified` nunca recebe "sempre". Uma escolha
`package`/`pair` de origem não verificada é registrada com escopo efetivo
`once`, e o rebaixamento é auditado explicitamente (`requestedScope` +
`reason: 'unverified-source'`), nunca silencioso. A escolha legada `flow`
(pré-Fase 2) também vale só para a entrega corrente.

Recibos históricos (v1/v2 e `once`) continuam disponíveis para consulta e
revogação, mas não autorizam novas entregas. Mudança de manifesto, nova
geração de execução ou novo par origem→destino invalidam o recibo. As
concessões explícitas do host continuam sendo avaliadas pela política
configurada. A verificação de conteúdo e o isolamento são controles
independentes. Ver [governança de eventos](event-governance.md).

## Pacotes não confiáveis

Pacotes no processo principal compartilham a autoridade do processo sobre o
sistema operacional. A identidade de pacote controla as operações do Lógos.

Em um host Linux, instale o Bubblewrap e defina
`LOGOS_ISOLATED_SANDBOX_ROOT` no ambiente do serviço antes de ativar pacotes
não confiáveis marcados como isolados. O diretório contém o Node e as
bibliotecas necessárias para inicializá-lo. A especificação da imagem e as
instruções de implantação estão no README do executor isolado.

O executor combina montagens de leitura com namespaces privados de rede e
processos. Arquivos externos, rede, processos e credenciais são acessados
pelas operações mediadas e autorizadas no host. O supervisor continua
responsável pela inicialização, falhas e encerramento. O modo sem Bubblewrap
continua disponível para a execução isolada de pacotes confiáveis.
