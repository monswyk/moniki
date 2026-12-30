# Structure et arbre

## Les niveaux

Moniki structure le contenu en niveaux fixes : tenant, space, projet, livre, chapitre, page et sous-page. Les livres peuvent aussi se trouver directement sous un tenant. Chaque niveau apparaît dans l'arbre de navigation, tu vois donc toujours toute la structure de ton tenant.

Les spaces contiennent le wiki humain. Les vaults (s'ils sont activés) contiennent les fichiers pour les agents IA.

## Les zones SPACES et VAULTS

Lorsque les vaults sont activés pour le tenant, l'arbre se divise en deux zones repliables séparées par une ligne : SPACES en haut, VAULTS en dessous. Les noms des zones restent en anglais dans toutes les langues. Chaque en-tête de zone possède un `+` : nouveau space ou, pour les administrateurs du tenant, nouveau vault. Sans vaults, l'arbre reste exactement comme avant. Dans les vaults, les dossiers apparaissent avant les fichiers, les deux triés par nom ; les fichiers Markdown s'affichent sans l'extension `.md`. Un clic sur un fichier du vault l'ouvre comme une page wiki à lire et, avec un droit d'écriture, à modifier (voir l'entrée sur les fichiers de vault dans Modifier) ; les lecteurs et les dossiers protégés l'ouvrent en lecture seule ; les images s'ouvrent dans une visionneuse, les autres pièces jointes se téléchargent.

## L'arbre de navigation

L'arbre est visible sur chaque page de ton tenant. Les lignes se déplient et se replient, et l'arbre mémorise ce que tu avais ouvert. La ligne courante est mise en évidence et amenée à l'écran.

## Créer quelque chose

Survoler une ligne et clique sur le `+` qui apparaît. Si plusieurs types sont autorisés, une petite fenêtre les propose en icônes. La nouvelle ligne apparaît sur place avec le nom prêt à éditer : Entrée (ou un clic ailleurs) enregistre, Échap annule. L'en-tête de l'arbre a un `+` pour un nouveau space. Le nom est le seul champ ; les adresses sont générées à partir de lui.

## Renommer

Double-clique sur un libellé dans l'arbre, ou sélectionne la ligne et appuie sur F2. Entrée enregistre, Échap annule.

## Déplacer par glisser-déposer

Fais glisser une ligne et dépose-la où tu veux :

- Un contour pointillé marque chaque ligne de dépôt autorisée.
- Un contour plein avec fond teinté signifie : déposer dans cette ligne.
- Un court trait entre deux lignes signifie : déposer avant ou après.
- Les lignes non autorisées s'estompent. Un nœud replié s'ouvre tout seul si tu t'arrêtes un instant dessus, et l'arbre défile près de ses bords.

## Supprimer

Ouvre le menu de la ligne (clic droit ou les `...` de la ligne), choisis Supprimer et confirme. Supprimer une ligne supprime tout ce qu'elle contient.

## Pages de synthèse

Ouvrir un space, un projet, un livre ou un chapitre affiche son contenu en liste ou en vignettes. Ces synthèses servent seulement à naviguer : créer et déplacer se font dans l'arbre, pas dans la synthèse.
