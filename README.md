# TES-HOME Finances

Application indépendante pour enregistrer les **dépenses et revenus** de TES-HOME, depuis un téléphone ou un ordinateur.
Elle a ses propres comptes, sa propre base de données (Cloudflare D1) et son propre stockage des reçus (Cloudflare R2).
Adresse prévue : **https://finances.tes-home.com**.

## Ce que fait la version actuelle (étape 1)

- **Comptes** : l’administrateur crée les comptes des membres et choisit l’accès de chacun :
  *Pas d’accès* (par défaut), *Sa caisse* (saisit et voit ses propres opérations),
  *Gestionnaire* (gère la caisse générale et voit tout).
  Il peut aussi changer un mot de passe ou désactiver un compte (ce qui ferme ses sessions).
- **Saisie** : dépense ou revenu, montant en FCFA, date, catégorie, libellé, moyen de paiement
  (espèces, Flooz, T-Money, banque, chèque, autre), chantier ou projet, photo du reçu ou PDF, note.
  Chaque saisie garde le nom de la personne qui l’a faite.
- **Caisses** : chaque personne a sa caisse, et il y a une caisse générale. Un revenu encaissé ou une dépense payée
  par un membre entre ou sort de **sa** caisse. Le membre **dépose** ensuite l’argent à la caisse générale :
  le dépôt sort aussitôt de sa caisse et reste « en attente » jusqu’à ce qu’un gestionnaire confirme la réception
  (ou le refuse : l’argent revient alors dans la caisse du membre). Un gestionnaire peut aussi remettre de l’argent
  de la caisse générale à un membre, qui confirme à son tour. Chaque mouvement garde qui l’a enregistré, qui l’a
  confirmé et quand : on sait toujours qui a encaissé, dépensé et déposé quoi.
- **Clients et dettes** : fiche client (nom, téléphone, lieu), avec ses devis (numéro, objet, montant, date, échéance).
  Un revenu peut être lié à un devis : c’est un paiement du client. Pour chaque devis, l’application montre ce qui est
  payé et le reste à payer, et pour tous les clients le total qu’ils doivent. Un paiement ne peut pas dépasser le reste dû.
  Seul un gestionnaire peut annuler un devis (le client ne le doit plus).
- **Catégories** : Matériel solaire, Transport, Salaires, Loyer, Marketing (dépenses) ;
  Vente de packs, Installation, Investisseurs (revenus). Les membres peuvent en ajouter.
- **Installable** sur le téléphone (icône « Finances »).

Prochaines étapes : journal avec corrections et historique, tableau de bord et export Excel, gestion de stock.

## Sécurité

Mots de passe hachés (PBKDF2), cookie de session `HttpOnly`/`Secure`, 10 essais de connexion par 15 minutes,
écritures refusées depuis un autre site, reçus visibles seulement par leur auteur et les comptes « voit tout ».
Le premier compte administrateur ne peut être créé qu’avec le code secret `SETUP_CODE`.

## Mise en ligne sur Cloudflare (une seule fois)

1. Créer la base et le bucket (compte Cloudflare de TES-HOME) :
   ```sh
   npx wrangler d1 create tes-home-finances
   npx wrangler r2 bucket create tes-home-finances-recus
   ```
   Recopier l’identifiant affiché pour la base dans `wrangler.jsonc` (`database_id`).
2. Dans Cloudflare → Workers & Pages → **Créer** → **Importer un dépôt** : choisir `tes-home-finances`.
   - Commande de build : *(vide)*
   - Commande de déploiement : `npx wrangler d1 migrations apply DB --remote && npx wrangler deploy`
3. Dans le Worker → Paramètres → Variables et secrets : ajouter le **secret** `SETUP_CODE`
   (au moins 12 caractères, gardé pour soi).
4. Le domaine `finances.tes-home.com` est déclaré dans `wrangler.jsonc` ; Cloudflare le crée au premier déploiement.
5. Ouvrir https://finances.tes-home.com, entrer le code d’installation et créer le compte administrateur.
   Ensuite : onglet **Membres et accès** pour créer les comptes de l’équipe.

Chaque push sur `main` redéploie l’application et applique les nouvelles migrations.

## Développement

```sh
npm ci
echo 'SETUP_CODE="code-installation-locale"' > .dev.vars
npm run dev          # http://localhost:8787
npm run check        # types, tests, build sans déploiement
```

Structure : `src/handle.ts` (routes et API), `src/auth.ts` (comptes et sessions), `src/rules.ts` (règles de saisie),
`src/pages/*.html` (pages), `migrations/` (schéma D1), `test/` (tests sur SQLite avec les vraies migrations).
