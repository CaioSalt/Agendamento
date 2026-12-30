# 💈 Avisador de agendamentos (WhatsApp)

Programa que roda na VPS e manda uma mensagem no WhatsApp do barbeiro sempre que entra um agendamento novo no site.

```
Site ──> Firebase ──> Avisador (VPS) ──> WhatsApp do chip ──> WhatsApp do barbeiro
```

- Usa a biblioteca **Baileys**, que conecta como um "aparelho conectado" (igual ao WhatsApp Web).
- ⚠️ Não é a API oficial da Meta. Use **sempre um chip separado** só para isso, nunca o WhatsApp pessoal de ninguém.
- Se a VPS cair, o site continua funcionando: os agendamentos de até 12 horas atrás são avisados quando o avisador voltar.
- Depois de avisar, o agendamento recebe o campo `avisado: true` no Firestore, para não ser avisado duas vezes.

## Arquivos

| Arquivo | O que é |
|---|---|
| `index.js` | O avisador |
| `mensagem.js` | Texto da mensagem (pode personalizar) |
| `painel.js` | Menu do painel pelo WhatsApp |
| `avisador.service` | Configuração para rodar como serviço no Linux (systemd) |

Na VPS ficam também, **fora do Git**:
- `/opt/avisador/config.env`: os números de telefone.
- `/opt/avisador/chave-firebase.json`: chave de administrador do Firebase. **É secreta.**
- `/opt/avisador/sessao/`: o login do WhatsApp. **É secreto**: quem tem essa pasta controla o WhatsApp do chip.

## Painel pelo WhatsApp

Os números autorizados mandam **`painel`** para o número do avisador e recebem um menu:

```
1 - Ver agendamentos de hoje
2 - Ver agendamentos do próximo dia
3 - Fechar o dia de hoje
4 - Fechar o próximo dia
5 - Fechar um ou mais horários
6 - Reabrir dia ou horário
7 - Pausar / retomar TODOS os agendamentos
0 - Sair
```

- Faz o mesmo que a aba **Folgas** e o botão **Fechar loja** do painel do site. As mudanças aparecem nos dois lugares.
- Usa a mesma configuração do site (`js/comum.js`): domingo fechado, sábado por ordem de chegada, horários.
- Antes de fechar um dia com clientes, mostra a lista e pede confirmação. Os clientes **não** são avisados nem cancelados.
- Na hora de reabrir, só apaga **bloqueios**, nunca o horário de um cliente.
- Um menu esquecido expira em 5 minutos.
- Números **não autorizados** não recebem resposta. O log anota `Mensagem ignorada` com os 4 últimos dígitos.
- O código fica em `painel.js`, separado do WhatsApp, para dar para testar as conversas com o emulador do Firestore.

**Quem pode usar:** a variável `NUMEROS_AUTORIZADOS` no `config.env`, com os números separados por vírgula (55 + DDD + número). Sem ela, só o `NUMERO_BARBEIRO` pode usar.
```bash
echo 'NUMEROS_AUTORIZADOS=5528999999999,5528988888888,5528977777777' >> /opt/avisador/config.env && systemctl restart avisador
```

## Alerta por e-mail se der problema (Healthchecks.io)

Opcional, mas recomendado. Com o WhatsApp conectado, o avisador manda um "estou vivo" para o [Healthchecks.io](https://healthchecks.io) a cada 5 minutos. Se os sinais pararem, você recebe um e-mail. Isso acontece quando o WhatsApp desconecta, o avisador trava ou a VPS cai. Se o WhatsApp for desconectado pelo celular, o aviso de falha é enviado na hora.

1. Crie uma conta grátis no Healthchecks.io e um check com:
   - **Period:** 5 minutes
   - **Grace time:** 10 minutes
2. Copie o link de ping (`https://hc-ping.com/...`). **Ele é secreto:** não coloque no GitHub.
3. Na VPS, adicione o link ao `config.env` e reinicie:
   ```bash
   echo 'HEALTHCHECK_URL=https://hc-ping.com/SEU-CODIGO' >> /opt/avisador/config.env && systemctl restart avisador
   ```
4. No log deve aparecer `Sinal de vida ligado (Healthchecks.io).` e, no site do Healthchecks, o check fica verde.

Sem o `HEALTHCHECK_URL`, o avisador funciona normalmente, só que sem o alerta.

## Comandos do dia a dia (na VPS)

```bash
systemctl status avisador          # está rodando?
journalctl -u avisador -f          # ver o que está acontecendo (Ctrl+C para sair)
systemctl restart avisador         # reiniciar
```

### Atualizar o código
```bash
cd /opt/avisador/app && git pull && cd avisador && npm ci --omit=dev && systemctl restart avisador
```

### Trocar o número do barbeiro
Edite `/opt/avisador/config.env` (`nano /opt/avisador/config.env`) e depois rode `systemctl restart avisador`.

### O WhatsApp foi desconectado
Rode `systemctl restart avisador` e depois `journalctl -u avisador -f`. Vai aparecer um novo código para digitar no celular, em *Aparelhos conectados > Conectar aparelho > Conectar com número de telefone*.

⚠️ O celular com o chip precisa abrir o WhatsApp de vez em quando. Depois de uns 14 dias sem conexão, o WhatsApp desconecta os aparelhos conectados.
