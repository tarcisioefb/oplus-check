# oplus-check

Compara os **apps de sistema** instalados num OPPO / OnePlus / realme (ColorOS / OxygenOS)
com as **versões publicadas** em fontes de referência, e mostra o que está defasado.

É o equivalente ColorOS do que o otree.pro faz no HyperOS: um "quem está velho e qual é a
última versão". Só que em vez de um app no celular, é um CLI que fala com o aparelho por ADB.

```
PACOTE                    APP              INSTALADO  PUBLICADO  REGIÃO  SITUAÇÃO
com.oplus.games           Game Assistant   11.0.9     11.1.3     CN      defasado
com.oplus.aiassistant     Pilot            16.3.10    16.3.12    —       defasado
com.android.incallui      Phone            17.8.14    17.8.15    —       defasado
com.oplus.filemanager     Meus arquivos    15.9.0     15.9.0     —       atualizado
```

## Por que não existe um "Otree do ColorOS"

A Otree funciona porque a Xiaomi publica builds de componente com changelog e os APKs são
assinados de forma consistente entre regiões. Na OPPO:

- componentes são assinados com chave de plataforma e amarrados ao **build + região**;
- ColorOS 16/17 verifica a origem de alguns apps (exige vir da loja) — sideload não passa sem root;
- não existe catálogo público com histórico de versão.

Então a comparação é feita a partir de duas fontes comunitárias: o canal
[`@oneoxygenos`](https://t.me/oneoxygenos) (ColorOS System Apps) e o APKMirror.

## Requisitos

- Node.js >= 21 (usa `fetch` nativo; zero dependências)
- `adb` no PATH (pacote `android-tools` no Alpine, `platform-tools` no resto)

## Pareamento (primeira vez)

A depuração sem fio do Android muda de porta a cada vez que é religada. O fluxo é:

1. No celular: **Configurações → Sistema → Opções do desenvolvedor → Depuração sem fio** (ligar).
2. Toque em **"Parear o dispositivo com um código de pareamento"** — aparece `IP:PORTA_PAR` e um código de 6 dígitos.
3. Na máquina:

```bash
./src/cli.js pair 192.168.31.239:41234 --code 123456 --device 192.168.31.239:35313
```

`PORTA_PAR` (pareamento) e `PORTA` (conexão) são **diferentes** — a primeira está na tela de
pareamento, a segunda na tela principal da depuração sem fio. O endereço de conexão fica salvo
em `.cache/config.json`; depois basta `./src/cli.js` (se o aparelho ainda estiver no mesmo IP/porta).

## Uso

```bash
./src/cli.js                          # usa o último endereço salvo
./src/cli.js --device 192.168.31.239:35313
./src/cli.js --only-outdated          # só o que está velho
./src/cli.js --md relatorio.md        # relatório em Markdown
./src/cli.js --json apps.json --csv apps.csv
./src/cli.js --fail-on-outdated       # exit 2 se algo estiver defasado (pra cron/CI)
```

Sem aparelho por perto:

```bash
./src/cli.js --save-dump dumpsys.txt --device <ip:porta>   # salva a leitura bruta
./src/cli.js --from-file dumpsys.txt --source none          # processa offline
```

## Opções principais

| Opção | Efeito |
| --- | --- |
| `--device <ip:porta>` | endereço da depuração sem fio |
| `--pair <ip:porta> --code <6 dígitos>` | pareia (porta de pareamento) |
| `--filter <regex>` | regex de pacotes (padrão: `com.oplus/coloros/heytap/oneplus/realme` + core Android) |
| `--all` | todos os pacotes com versão |
| `--all-apps` | mostra também CN/IN e serviços internos (desliga o filtro de fit) |
| `--source both\|telegram\|apkmirror\|none` | fontes de comparação (padrão `both`) |
| `--region <tag>` | força a região do cruzamento (`GLO`, `EEA`, `IN`, `CN`) |
| `--pages <n>` | profundidade do histórico do Telegram (padrão 20 ≈ alguns meses) |
| `--apk-max <n>` | limite de consultas ao APKMirror por execução (padrão 25) |
| `--reader on\|off` | usa `r.jina.ai` quando o APKMirror bloqueia a leitura (padrão `on`) |
| `--refresh` | ignora o cache de 6h |
| `--wide` / `--no-color` | layout |

## Fontes, e o que cada uma não faz

**Telegram (`@oneoxygenos`)** — índice montado a partir dos posts do canal (nome do APK,
pacote, versão, marcador de região quando existe). É a fonte principal: cobre dezenas de
pacotes `com.oplus.*`/`com.coloros.*`/`com.heytap.*`. Limitações: o marcador de região só
aparece nos posts recentes, e o canal também publica módulos LSPosed (ignorados por não
terem pacote).

**APKMirror** — consulta pontual, só para pacotes da família OPPO/HeyTap que o canal não
cobre (apps de outros fabricantes reusam nomes genéricos como `com.android.incallui`, então
esses ficam de fora para não gerar comparação falsa). O APKMirror aplica rate-limit agressivo
neste tipo de cliente; o módulo espaça as chamadas e, quando a página vem bloqueada, usa
`r.jina.ai` como leitor — **isso é um salto por terceiro** (só o nome do pacote é enviado).
Desligue com `--reader off`. Pacotes não encontrados ficam em cache por 24h para não repetir
a consulta lenta.

## Filtro de fit (padrão)

Só entra na tabela o que faz sentido pra sua build. Cada pacote recebe um escopo:

| Escopo | Como é decidido | Aparece por padrão |
| --- | --- | --- |
| `fit` | versão publicada existe e é compatível com a região do aparelho (global/EU) | sim |
| `other-region` | versão publicada só existe em CN/IN | não |
| `noref` | sem versão publicada, mas o app tem ícone (é app de verdade) | listado embaixo |
| `internal` | sem versão publicada e sem launcher (serviço/plugin do sistema) | não |

"Tem ícone" não é chute por nome: é uma consulta única ao aparelho
(`cmd package query-activities ... LAUNCHER`) que devolve os pacotes com entrada de launcher.
Serviços internos (`com.oplus.ndsf`, `nfcengineertest`, `pantanal.ums`…) ficam de fora do relatório
e também não são consultados no APKMirror — o que deixa a execução em poucos segundos.

Pra ver tudo: `--all-apps`. O JSON/CSV sempre trazem o campo `scope`, então dá pra filtrar fora.

## A cada conexão

A versão do sistema é lida do aparelho toda vez (nada de cache de ROM). Se o `ro.build.display.id`
mudou desde a última execução, o script **força a atualização do índice** antes de comparar — é assim
que um OTA novo não vira uma tabela inteira de "à frente". Se mesmo assim mais de 30% dos apps
aparecerem à frente, ele avisa que o índice pode estar velho e sugere `--refresh`.

## Região: ROM ≠ idioma

O ColorOS guarda duas coisas diferentes:

- `persist.sys.oplus.region` — região **configurada** (idioma/loja). Um aparelho europeu com
  idioma português mostra `BR` aqui.
- `ro.build.display.id` — a **variante do build**, que é o que importa pra casar versão:
  `CPH2791_17.0.1.201(EX01)` = build global (`EX`), `(CN01)` = China, EEA/`(EU..)` = Europa.

O script usa a variante do build (`GLO`/`EEA`/`IN`/`CN`) para escolher qual versão publicada
comparar, mostra a região configurada à parte no cabeçalho, e aceita `--region` pra forçar.

## Como interpretar
- **defasado** — existe versão mais nova publicada numa das fontes.
- **atualizado** — mesma versão.
- **à frente** — a sua build é mais nova que a última publicada (acontece com builds de teste/regionais).
- **sem referência** — nenhuma fonte tem o pacote (normal para apps exclusivos da sua região).
- **nota "só CN"** — a única versão publicada é da build chinesa; **não instale** em aparelho global.

## Antes de instalar qualquer APK

1. Confira a região: APK de build CN em aparelho global costuma falhar com `INSTALL_FAILED_UPDATE_INCOMPATIBLE`.
2. Prefira a mesma linha de ColorOS (16 → 16, 17 → 17).
3. `adb install -r -d arquivo.apk` resolve update/downgrade, mas não fura checagem de assinatura/loja.
4. Não substitua componentes de UI/core (System UI, launcher, framework) fora do OTA — o risco de bootloop
   no ColorOS é real. Deixe esses pro update oficial.
5. Backup antes. Sempre.

## Estrutura

```
src/cli.js        orquestra: adb → índice → comparação → saída
src/device.js     adb (pair/connect), dumpsys, getprop
src/version.js    parse/compare de versão, escolha por região
src/telegram.js   índice do canal @oneoxygenos (cache 6h)
src/apkmirror.js  consulta pontual de pacotes que faltam no canal
src/report.js     tabela/CSV/Markdown/JSON
test/selftest.mjs verificações offline (npm test)
```

Cache e endereço do aparelho ficam em `.cache/` (fora do git).
