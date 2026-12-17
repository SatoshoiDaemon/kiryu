# Progressão de XP v2

A definição única dos coeficientes está em `src/modules/xp.js`. Os limiares são 100 + 40 × nível até 100, 4.100 + 120 × (nível − 100) até 300 e 28.100 + 120 × (nível − 300) + 0,6 × (nível − 300)² depois disso, arredondados ao inteiro mais próximo. O acumulado soma os limiares individuais arredondados. A conversão inversa usa busca binária.

## Impacto da curva

Os valores acumulados representam XP desde o nível zero até o início do nível indicado. As diferenças são relativas à curva anterior.

| Nível | Próximo antigo | Próximo novo | Diferença | Acumulado antigo | Acumulado novo | Diferença |
|---:|---:|---:|---:|---:|---:|---:|
| 10 | 1.100 | 500 | -54,55% | 5.500 | 2.800 | -49,09% |
| 25 | 2.600 | 1.100 | -57,69% | 32.500 | 14.500 | -55,38% |
| 50 | 5.100 | 2.100 | -58,82% | 127.500 | 54.000 | -57,65% |
| 100 | 10.100 | 4.100 | -59,41% | 505.000 | 208.000 | -58,81% |
| 150 | 15.100 | 10.100 | -33,11% | 1.132.500 | 560.000 | -50,55% |
| 200 | 20.100 | 16.100 | -19,90% | 2.010.000 | 1.212.000 | -39,70% |
| 300 | 30.100 | 28.100 | -6,64% | 4.515.000 | 3.416.000 | -24,34% |
| 350 | 35.100 | 35.600 | 1,42% | 6.142.500 | 4.992.255 | -18,73% |
| 400 | 40.100 | 46.100 | 14,96% | 8.020.000 | 7.017.010 | -12,51% |
| 500 | 50.100 | 76.100 | 51,90% | 12.525.000 | 13.012.020 | 3,89% |
| 600 | 60.100 | 118.100 | 96,51% | 18.030.000 | 22.601.030 | 25,35% |
| 700 | 70.100 | 172.100 | 145,51% | 24.535.000 | 36.984.040 | 50,74% |
| 800 | 80.100 | 238.100 | 197,25% | 32.040.000 | 57.361.050 | 79,03% |
| 900 | 90.100 | 316.100 | 250,83% | 40.545.000 | 84.932.060 | 109,48% |
| 1.000 | 100.100 | 406.100 | 305,69% | 50.050.000 | 120.897.070 | 141,55% |

A exigência para o próximo nível ultrapassa a curva antiga por volta do nível 344. No nível 400, o próximo nível exige 14,96% a mais, embora o acumulado ainda seja menor. No nível 1.000, a exigência por nível é 305,69% maior. Os coeficientes permanecem os especificados.

## Migração

A versão do perfil é registrada em `xpCurveVersion`. Perfis sem versão ou com versão 1 mantêm o nível e recebem a proporção do XP parcial antigo aplicada ao novo limiar, arredondada ao inteiro mais próximo e limitada a um XP abaixo do próximo nível. A atualização condicional verifica nível, XP e versão. Concessões concorrentes usam a mesma comparação e repetem a leitura em caso de conflito. O marcador e os valores anteriores e novos são gravados atomicamente em `xpMigration`.

A inicialização percorre os perfis legados antes de conectar ao Discord. Reinícios retomam perfis pendentes. O resultado agregado por servidor fica em `AdminAudit`, com operação `xp_curve_migration`. A migração não chama concessões de XP ou notificações. Mantenha apenas uma versão do bot em execução durante a atualização, pois versões antigas não verificam a versão da curva.

## Verificação

Execute `node scripts/xp-curve-impact.js` para a tabela e `node scripts/xp-curve-impact.js --profiles` para um resumo somente leitura usando TLS. A validação com MongoDB descartável usa `XP_TEST_MONGO_URI` apontando para uma instância local e `node scripts/validate-xp-migration-local.js`. O script cria e remove somente seu banco temporário.

XP de mensagens, voz, multiplicadores, cooldowns, elegibilidade, recompensas e economia permanecem inalterados. Sorteios continuam usando o serviço de XP sem multiplicadores.

## Prévia de produção em 17/12/2026

A leitura via TLS encontrou 111 perfis legados e nenhum inválido. Destes, 104 estavam nos níveis 0–99, três nos níveis 100–299, dois nos níveis 300–399 e dois nos níveis 400+. A simulação preservou todos os níveis. O XP parcial diminuiu em 89 perfis, aumentou em dois e permaneceu igual em 20. A soma do XP parcial passaria de 210.180 para 186.285. O erro máximo de arredondamento observado foi 0,5 XP.

Não há histórico temporal completo de ganhos de XP por membro para estimar o tempo de progressão real.
