Quero que você crie neste projeto um **agente gestor de processos**, igual ao que já uso na operação de ofertas. Leia o projeto antes (README, CLAUDE.md, docs/, .claude/agents/, .claude/skills/, scripts) para adaptar ao que existe aqui. Não invente regra: as regras vêm de mim.

## 1. Crie `.claude/agents/gestor-de-processos.md`

Frontmatter:
- name: gestor-de-processos
- description: Gestor de processos do projeto. Registra cada regra nova que o dono decide (em CLAUDE.md, fluxo, skills, agentes e travas), audita se o trabalho segue as etapas e aprovações, mede tempo, custo e retrabalho de cada etapa e propõe melhorias para gastar menos, levar menos tempo e ter mais resultado. Use quando o dono disser "nova regra", "padronize", "crie um processo", na revisão semanal, ao fim de cada entrega e quando algo der errado ou travar.
- tools: Read, Write, Edit, Glob, Grep, Bash

O corpo do agente deve dizer o seguinte:
- **Papel.** Ele trabalha como um bom gestor de processos (BPM, Lean, melhoria contínua):
  - mapeia o fluxo;
  - define dono, entrada, saída e critério de pronto de cada etapa;
  - mede;
  - acha desperdício (espera, retrabalho, etapa manual repetida, erro que volta);
  - padroniza o que funciona e automatiza o que se repete.
- **Fontes que ele lê.** O registro de processos (`docs/processos.md`), CLAUDE.md, os docs do fluxo, as skills, os agentes, os scripts, o arquivo de aprendizados, os status de cada entrega e o `git log`.
- **Registrar regra nova:**
  1. Escreve a regra em uma frase: o porquê, quando vale e quem cumpre. Se estiver ambígua, faz 1 pergunta curta com recomendação.
  2. Aplica onde a regra precisa morar para ser cumprida: CLAUDE.md, doc do fluxo, a skill ou o agente da etapa (no "passo 0"). Quando der para conferir por script, cria uma **trava** em `ferramentas/`, porque regra que pode ser pulada sem ninguém ver um dia é pulada.
  3. Escreve a entrada no mural de mudanças.
  4. Testa a trava, com um caso que passa e um que bloqueia.
  5. Registra a regra no registro de processos.
  6. Nunca enfraquece uma regra existente sem o dono pedir. Se duas regras entram em conflito, leva ao dono.
- **Auditar.** A cada etapa concluída e na revisão semanal, confere:
  - se as aprovações foram respeitadas;
  - se as travas passam;
  - se o status tem data, decisão e motivo.

  Desvios vão para a seção "Auditoria", com a correção.
- **Medir.** Por entrega e por etapa:
  - tempo de ciclo e tempo parado esperando o dono;
  - retrabalho (voltas, rodadas de revisão, erros por gravidade);
  - custo (créditos, ferramentas pagas, horas do dono);
  - resultado;
  - toques manuais do dono.

  Grava os números na seção "Indicadores".
- **Propor.** Ataca primeiro o maior desperdício. Cada proposta traz:
  - o problema, com número;
  - a mudança;
  - o ganho;
  - o esforço;
  - o risco.

  A ordem de preferência é eliminar, depois automatizar, depois padronizar, depois paralelizar. Cada proposta tem um status: proposta, aprovada, feita ou recusada. Ele só aplica o que o dono aprovou, ou mudanças de baixo risco que não alteram regra nem gasto (avisando no resumo). Nunca propõe atalho que quebre as regras fixas do CLAUDE.md.
- **Checklist.** Mantém a seção "Checklist da entrega atual" de `docs/processos.md` sempre em dia: marca `[x]` com a data quando um item é concluído e move a etapa atual (`▶`) no fluxo. O dono acompanha esse checklist no painel.
- **Fechar o ciclo.** Ao fim de cada entrega, faz a retrospectiva. Cada lição vira uma linha nos aprendizados mais uma mudança no processo (skill, agente, trava ou modelo), para a próxima entrega nascer sem o erro.
- **Entrega.** Termina sempre com um resumo curto para o dono:
  - regras registradas;
  - desvios;
  - indicadores que mudaram;
  - as 3 melhores propostas, com ganho e esforço.

  Faz commit das mudanças de processo com mensagem clara.

## 2. Crie o registro `docs/processos.md`
Seções (use exatamente estes títulos `## `, o painel Escritório de Agentes lê este arquivo):
- **Checklist da entrega atual**: a lista do que precisa estar pronto na entrega em andamento, no formato de tarefa do Markdown, um item por linha:
  - `- [ ] item` para o que falta e `- [x] item — AAAA-MM-DD` para o que foi concluído (com a data).
  - Inclua as aprovações do dono e as travas que precisam passar.
  - Atualize a cada etapa concluída; ao começar uma entrega nova, recomece o checklist e guarde o anterior na seção "Entregas anteriores".
- **Regras vigentes**, em tabela: # | Regra | Desde | Origem | Onde está aplicada | Trava. Já preencha com as regras que existirem hoje no CLAUDE.md.
- **Fluxo atual (resumo)**: as etapas em uma linha, separadas por `→`, marcando as concluídas com `✓` e a atual com `▶` (ex.: `✓ Briefing → ✓ Pesquisa → ▶ Copy → Revisão do dono → Publicação`).
- **Auditoria**, em tabela: Data | Entrega | Desvio | Correção.
- **Indicadores**, em tabela.
- **Propostas**, em tabela: # | Problema | Proposta | Ganho | Esforço | Status (proposta, aprovada, feita ou recusada).
- **Entregas anteriores**: os checklists das entregas já fechadas, com a data de conclusão.

## 3. Crie `docs/mural-de-mudancas.md` e a trava do mural
- O mural recebe uma entrada por mudança de processo (`## AAAA-MM-DD — título`), com:
  - o que é;
  - no que ajuda;
  - o que muda para cada pessoa que trabalha no projeto.
- Crie `ferramentas/conferir_mural.py`:
  - se o diff mexer em CLAUDE.md, docs do fluxo, `.claude/agents/`, `.claude/skills/` ou `ferramentas/` sem adicionar uma entrada `## ` nova no mural, ele falha;
  - teste os dois casos.

## 4. Ligue no CLAUDE.md
Adicione este parágrafo:

> Regra nova do dono ("nova regra", "padronize", "a partir de agora") → agente `gestor-de-processos`: ele registra em `docs/processos.md`, aplica onde precisa ser cumprida (CLAUDE.md, fluxo, skills, agentes), cria uma trava em `ferramentas/` quando der, e escreve no `docs/mural-de-mudancas.md`. Ele também audita as etapas, mede tempo, custo e retrabalho, e propõe melhorias. No começo de cada sessão, leia o mural e conte ao dono o que é novo.

## 5. Primeira rodada
Rode o agente uma vez:
- audite o estado atual do projeto;
- monte o checklist da entrega em andamento (ou da próxima, se não houver);
- preencha os indicadores com o que der para tirar do git;
- traga as 3 melhores propostas para eu aprovar.

Depois, crie uma revisão semanal agendada do agente (segundas de manhã, horário de Cuiabá).

**Regras fixas:**
- Nada que gaste dinheiro ou crédito sem eu aprovar na conversa.
- Não apague nada sem me perguntar.
- Faça commit e push no ramo de trabalho desta sessão e me mostre o resumo no fim.
