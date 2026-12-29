# Tokens et accès IA

## MCP et API

Ouvre Réglages puis MCP et API. Crée un token personnel avec un nom, un accès et
éventuellement une date d’expiration. « Lecture seule » est présélectionné et ne peut rien
modifier ; « Accès complet » seulement si un programme doit vraiment écrire. Le secret
s’affiche exactement une fois : copie-le tout de suite dans ton outil ; un token ne peut ensuite
être que révoqué, jamais relu. Les administrateurs de tenant voient en plus tous les tokens
de leur tenant et peuvent éteindre l’accès MCP du tenant ; les clients connectés le
perdent immédiatement.

## Connecter un client MCP

Moniki parle MCP (Model Context Protocol). Le bloc « Connecter un client » affiche l’adresse
de cette instance suivie de `/mcp`, le header Authorization et une commande Claude Code prête à
l’emploi, chacun avec un bouton de copie ; authentifie-toi avec ton token comme jeton bearer. Le
client lit le contenu comme toi ; avec un token d’accès complet il peut aussi écrire. Un token
agit en ton nom : crée-en un par outil, préfère la lecture seule et révoque-le quand
l’outil disparaît. Pour l’API normale, les tokens restent utilisables même quand MCP est
éteint.

## Connecter Claude Desktop

Claude Desktop se connecte via une extension de bureau — sans Node.js ni adresse publique. Sur la page
« MCP et API », cliquez sur « Télécharger l’extension » pour obtenir `moniki.mcpb`. Dans Claude Desktop,
ouvrez Paramètres > Extensions, ajoutez le fichier et saisissez l’adresse de votre instance (avec ou
sans `/mcp`) ainsi qu’un jeton pris sur la page. Si Moniki utilise un certificat d’une autorité de
certification interne, indiquez ce fichier dans le réglage facultatif du certificat CA. L’extension ne
fait que relayer les requêtes : les nouveaux outils Moniki apparaissent sans nouvelle extension ; avec
un jeton en lecture seule, Claude Desktop ne peut que lire.

## Gérer les vaults

Ouvrez les Paramètres et ouvrez Vaults, listé après Sauvegarde ; la page n’est visible que par les
administrateurs du tenant. Activez « Utiliser les vaults dans le tenant <nom> » — c’est désactivé par
défaut. Pour le désactiver, une courte confirmation prévient : les agents perdent l’accès, tous les
fichiers sont conservés. Tant que l’interrupteur est éteint, la page n’affiche que l’interrupteur et
son explication.

Une fois les vaults activés, la page liste chaque vault avec son nom, le nombre de fichiers, les
agents ayant accès et la dernière modification avec l’heure et l’auteur. Les agents ayant accès sont
les utilisateurs portant un rôle sur le vault, administrateurs du tenant exclus ; au-delà de trois,
ils s’affichent en `+n`. Par vault : Renommer, Gérer l’accès, Exporter et Supprimer — Supprimer
confirme et déplace le vault dans la corbeille des vaults, où vous pouvez le restaurer ou le purger.

« Nouveau vault » demande seulement un nom. « Gérer l’accès » donne aux utilisateurs et aux groupes
le rôle admin, editor ou reader, puis ajoute, modifie et retire ces droits. Comme l’indique
l’astuce de la page : donnez à chaque agent son propre utilisateur et son propre jeton dans
Paramètres > MCP et API.

« Importer un dossier » accepte un fichier ZIP ou un dossier choisi dans le navigateur, que le
navigateur emballe en ZIP. La cible est un vault nouveau ou existant ; une vérification s’exécute
d’abord, puis vous choisissez le sort des fichiers existants : ignorer, remplacer ou garder les deux.
L’importation affiche la progression et se termine par un rapport.

## Agents et vaults

Lorsque les vaults sont activés pour le tenant, un agent travaille dans un vault comme dans un
dossier de fichiers. Les outils reçoivent un vault (nom ou id) et un chemin : `list_vaults`,
`vault_list`, `vault_read`, `vault_write`, `vault_edit`, `vault_append`, `vault_mkdir`, `vault_move`,
`vault_delete` et `vault_restore`, `vault_search`, `vault_backlinks`, `vault_history` et
`vault_read_version`. Chaque remplacement indique le hash du contenu lu la dernière fois ; un hash
obsolète répond `version_conflict` avec le hash actuel, et `vault_edit` ne modifie que le texte qui
apparaît exactement une fois. Les erreurs indiquent des chemins similaires et l'étape manquante afin
que l'agent puisse continuer. Un fichier unique se lit aussi comme ressource
`moniki://vault/<id du vault>/<chemin>`. Les rôles du vault et les dossiers protégés s'appliquent
comme dans l'application ; avec un jeton en lecture seule, les outils de modification ne sont
même pas proposés.
