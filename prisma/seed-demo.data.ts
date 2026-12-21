// The texts of the demo seed (seed-demo.ts): invented companies, projects and effets of an
// engineering office in Cameroon. No real person, company or address.

export const CORRESPONDENTS = [
  [
    'Ministère des Travaux Routiers (démo)',
    'Administration publique',
    'Yaoundé',
    'Direction des études techniques',
  ],
  [
    'Communauté Urbaine de Mbankolo',
    'Administration publique',
    'Yaoundé',
    'Service des marchés',
  ],
  [
    'Office Régional de l’Eau du Littoral',
    'Administration publique',
    'Douala',
    'Cellule des projets',
  ],
  [
    'Laboratoire GéoSols Cameroun',
    'Partenaire technique',
    'Douala',
    'Pôle essais',
  ],
  ['BTP Sanaga SARL', 'Entreprise', 'Edéa', 'Direction travaux'],
  ['Constructions Wouri & Fils', 'Entreprise', 'Douala', 'Direction technique'],
  ['Bétons du Mungo SA', 'Entreprise', 'Nkongsamba', 'Service qualité'],
  ['Élec Horizon', 'Prestataire', 'Douala', 'Bureau d’études'],
  ['Topo Précision', 'Prestataire', 'Bafoussam', 'Équipe terrain'],
  ['Cabinet Juridique Ekobo', 'Prestataire', 'Douala', 'Secrétariat'],
  [
    'Fonds de Développement des Territoires',
    'Partenaire technique',
    'Yaoundé',
    'Suivi des conventions',
  ],
  [
    'Hydro Conseil Afrique',
    'Partenaire technique',
    'Limbé',
    'Pôle hydraulique',
  ],
  [
    'Assurances La Providence Verte',
    'Entreprise',
    'Douala',
    'Service sinistres',
  ],
  [
    'Mme Clarisse Bella',
    'Personne physique',
    'Kribi',
    'Propriétaire riveraine',
  ],
] as const;

export const CONTACT_NAMES = [
  'Alphonse Ndzana',
  'Berthe Moukouri',
  'Désiré Fotso',
  'Estelle Njoya',
  'Fabrice Onana',
  'Georgette Eyenga',
  'Honoré Talla',
  'Irène Mapouka',
  'Jules Akono',
  'Lydie Simo',
  'Maurice Ebanda',
  'Noëlle Tamo',
  'Olivier Biloa',
  'Pélagie Kuate',
] as const;

export type ProjectSpec = {
  name: string;
  reference: string;
  contentType: 'DOSSIERS' | 'CONTRATS';
  status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED' | 'ARCHIVED';
  mode: string;
  budget: number;
  /** Rank of its maître d'ouvrage in CORRESPONDENTS. */
  owner: number;
  statusReason?: string;
  /** DOSSIERS: its dossiers. CONTRATS: its contracts. */
  dossiers?: DossierSpec[];
  contracts?: ContractSpec[];
};
export type DossierSpec = {
  title: string;
  target: 'OPEN' | 'IN_PROGRESS' | 'LATE' | 'CLOSED' | 'ARCHIVED';
  priority?: 'URGENT' | 'NORMAL' | 'LOW';
  restricted?: boolean;
  type: string;
  keywords: string[];
};
export type ContractSpec = {
  title: string;
  type: 'MOE' | 'AMO' | 'TRAVAUX' | 'ETUDES' | 'CONTROLE' | 'AUTRE';
  amount: number;
  client: number;
  dossiers?: DossierSpec[];
};

export const DOSSIER_TYPES = [
  'Études',
  'Exécution',
  'Administratif',
  'Contentieux',
  'Réception',
];

export const PROJECTS: ProjectSpec[] = [
  {
    name: 'Réhabilitation de la voirie de Mbankolo – lot 2',
    reference: 'RVM-L2',
    contentType: 'DOSSIERS',
    status: 'ACTIVE',
    mode: 'Maîtrise d’œuvre',
    budget: 1_850_000_000,
    owner: 1,
    dossiers: [
      {
        title: 'Études d’exécution de la chaussée',
        target: 'IN_PROGRESS',
        priority: 'URGENT',
        type: 'Études',
        keywords: ['chaussée', 'plans EXE'],
      },
      {
        title: 'Contrôle géotechnique des remblais',
        target: 'LATE',
        priority: 'URGENT',
        type: 'Exécution',
        keywords: ['géotechnique', 'remblais'],
      },
      {
        title: 'Suivi des réunions de chantier',
        target: 'IN_PROGRESS',
        type: 'Exécution',
        keywords: ['chantier', 'comptes rendus'],
      },
      {
        title: 'Installation et sécurité du chantier',
        target: 'CLOSED',
        type: 'Administratif',
        keywords: ['sécurité', 'installation'],
      },
    ],
  },
  {
    name: 'Station de traitement d’eau de Dibamba',
    reference: 'STE-DIB',
    contentType: 'DOSSIERS',
    status: 'ACTIVE',
    mode: 'Assistance technique',
    budget: 4_200_000_000,
    owner: 2,
    dossiers: [
      {
        title: 'Dossier hydraulique – prise d’eau',
        target: 'IN_PROGRESS',
        type: 'Études',
        keywords: ['hydraulique', 'prise d’eau'],
      },
      {
        title: 'Génie civil des bassins de décantation',
        target: 'IN_PROGRESS',
        priority: 'URGENT',
        type: 'Études',
        keywords: ['béton', 'bassins'],
      },
      {
        title: 'Réclamation de BTP Sanaga – délais',
        target: 'LATE',
        restricted: true,
        type: 'Contentieux',
        keywords: ['réclamation', 'délais'],
      },
      {
        title: 'Réseau électrique et automatisme',
        target: 'OPEN',
        priority: 'LOW',
        type: 'Études',
        keywords: ['électricité', 'automatisme'],
      },
    ],
  },
  {
    name: 'Assistance aux collectivités du Littoral',
    reference: 'ACL-26',
    contentType: 'CONTRATS',
    status: 'ACTIVE',
    mode: 'Contrat-cadre',
    budget: 620_000_000,
    owner: 10,
    contracts: [
      {
        title: 'Assistance à maîtrise d’ouvrage – marchés couverts',
        type: 'AMO',
        amount: 145_000_000,
        client: 1,
        dossiers: [
          {
            title: 'Programme fonctionnel des marchés couverts',
            target: 'IN_PROGRESS',
            type: 'Études',
            keywords: ['programme', 'marchés'],
          },
        ],
      },
      {
        title: 'Contrôle des travaux de drainage pluvial',
        type: 'CONTROLE',
        amount: 98_500_000,
        client: 2,
      },
      {
        title: 'Études topographiques de la zone nord',
        type: 'ETUDES',
        amount: 37_250_000,
        client: 10,
      },
    ],
  },
  {
    name: 'Pont sur la rivière Nkam',
    reference: 'PRN',
    contentType: 'CONTRATS',
    status: 'ACTIVE',
    mode: 'Maîtrise d’œuvre complète',
    budget: 7_600_000_000,
    owner: 0,
    contracts: [
      {
        title: 'Maîtrise d’œuvre du pont et de ses accès',
        type: 'MOE',
        amount: 412_000_000,
        client: 0,
        dossiers: [
          {
            title: 'Fondations profondes et pieux d’essai',
            target: 'IN_PROGRESS',
            priority: 'URGENT',
            type: 'Exécution',
            keywords: ['pieux', 'fondations'],
          },
          {
            title: 'Notes de calcul du tablier',
            target: 'IN_PROGRESS',
            type: 'Études',
            keywords: ['tablier', 'calcul'],
          },
        ],
      },
      {
        title: 'Travaux préparatoires et déviation',
        type: 'TRAVAUX',
        amount: 286_000_000,
        client: 4,
      },
    ],
  },
  {
    name: 'Siège social – immeuble Bonapriso',
    reference: 'SSB',
    contentType: 'DOSSIERS',
    status: 'SUSPENDED',
    mode: 'Conception-réalisation',
    budget: 980_000_000,
    owner: 12,
    statusReason: 'Attente du permis de construire modificatif',
    dossiers: [
      {
        title: 'Permis de construire modificatif',
        target: 'IN_PROGRESS',
        type: 'Administratif',
        keywords: ['permis', 'urbanisme'],
      },
      {
        title: 'Façades et menuiseries extérieures',
        target: 'OPEN',
        priority: 'LOW',
        type: 'Études',
        keywords: ['façades'],
      },
    ],
  },
  {
    name: 'École primaire de Mbanga',
    reference: 'EPM',
    contentType: 'DOSSIERS',
    status: 'CLOSED',
    mode: 'Maîtrise d’œuvre',
    budget: 215_000_000,
    owner: 1,
    statusReason: 'Réception définitive prononcée',
    dossiers: [
      {
        title: 'Réception des travaux – école de Mbanga',
        target: 'CLOSED',
        type: 'Réception',
        keywords: ['réception', 'réserves'],
      },
      {
        title: 'Décompte général et définitif',
        target: 'ARCHIVED',
        type: 'Administratif',
        keywords: ['décompte', 'DGD'],
      },
    ],
  },
  {
    name: 'Audit énergétique des bâtiments publics',
    reference: 'AEB',
    contentType: 'CONTRATS',
    status: 'ARCHIVED',
    mode: 'Étude',
    budget: 64_000_000,
    owner: 10,
    statusReason: 'Étude livrée et soldée',
    contracts: [
      {
        title: 'Audit énergétique – 12 bâtiments',
        type: 'ETUDES',
        amount: 58_000_000,
        client: 10,
      },
    ],
  },
];

export const INCOMING_SUBJECTS: {
  subject: string;
  type: string;
  nature: string;
}[] = [
  {
    subject: 'Transmission des plans d’exécution indice B',
    type: 'Document',
    nature: 'Rapport',
  },
  {
    subject: 'Demande de prolongation du délai d’exécution',
    type: 'Courrier',
    nature: 'Demande d’information',
  },
  {
    subject: 'Rapport d’essais de compactage – semaine 42',
    type: 'Document',
    nature: 'Rapport',
  },
  {
    subject: 'Éprouvettes de béton pour essais à 28 jours',
    type: 'Matière / spécimen',
    nature: 'Rapport',
  },
  {
    subject: 'Observations sur la note de calcul des fondations',
    type: 'Courrier',
    nature: 'Réponse administrative',
  },
  {
    subject: 'Convocation à la réunion de chantier n° 14',
    type: 'Courrier',
    nature: 'Demande d’information',
  },
  {
    subject: 'Clé USB – relevés topographiques bruts',
    type: 'Support numérique',
    nature: 'Rapport',
  },
  {
    subject: 'Dossier technique des équipements de pompage',
    type: 'Dossier complet',
    nature: 'Rapport',
  },
  {
    subject: 'Notification de l’ordre de service n° 3',
    type: 'Courrier',
    nature: 'Réponse administrative',
  },
  {
    subject: 'Demande d’agrément d’un sous-traitant',
    type: 'Courrier',
    nature: 'Demande d’information',
  },
  {
    subject: 'Procès-verbal de réception des ferraillages',
    type: 'Document',
    nature: 'Rapport',
  },
  {
    subject: 'Réclamation relative aux nuisances du chantier',
    type: 'Courrier',
    nature: 'Demande d’information',
  },
  {
    subject: 'Échantillons de granulats 0/31,5',
    type: 'Matière / spécimen',
    nature: 'Rapport',
  },
  {
    subject: 'Attestation d’assurance décennale 2026',
    type: 'Document',
    nature: 'Réponse administrative',
  },
  {
    subject: 'Demande de paiement de la situation n° 5',
    type: 'Courrier',
    nature: 'Demande d’information',
  },
  {
    subject: 'Étude d’impact environnemental – version provisoire',
    type: 'Document',
    nature: 'Rapport',
  },
  {
    subject: 'Réponse à la demande d’autorisation de voirie',
    type: 'Courrier',
    nature: 'Réponse administrative',
  },
  {
    subject: 'Fiches techniques des canalisations PEHD',
    type: 'Document',
    nature: 'Rapport',
  },
];

export const OUTGOING_SUBJECTS = [
  'Observations sur les plans d’exécution indice B',
  'Avis sur la demande de prolongation de délai',
  'Compte rendu de la réunion de chantier n° 13',
  'Transmission du rapport mensuel d’avancement',
  'Mise en demeure de lever les réserves',
  'Demande de pièces complémentaires',
  'Notification de l’avis sur le sous-traitant',
  'Transmission de la note de calcul visée',
  'Invitation à la visite préalable à la réception',
  'Réponse à la réclamation du 12 octobre',
  'Transmission du certificat de paiement',
  'Programme des essais de laboratoire',
];

export const TASKS: {
  title: string;
  description: string;
  deliverables: string[];
}[] = [
  {
    title: 'Vérifier les plans reçus',
    description: 'Contrôler la cohérence avec l’APD et relever les écarts.',
    deliverables: ['Plans annotés', 'Liste des écarts'],
  },
  {
    title: 'Rédiger la réponse au correspondant',
    description: 'Préparer un projet de réponse argumenté.',
    deliverables: ['Projet de réponse'],
  },
  {
    title: 'Contrôler la note de calcul',
    description: 'Refaire les vérifications principales et conclure.',
    deliverables: ['Note de vérification', 'Feuille de calcul'],
  },
  {
    title: 'Organiser la visite de site',
    description:
      'Fixer la date, prévenir l’entreprise et rédiger le compte rendu.',
    deliverables: ['Compte rendu de visite'],
  },
  {
    title: 'Analyser le rapport d’essais',
    description: 'Comparer les résultats aux exigences du CCTP.',
    deliverables: ['Synthèse des essais'],
  },
  {
    title: 'Mettre à jour le planning des travaux',
    description: 'Intégrer les délais demandés et mesurer les conséquences.',
    deliverables: ['Planning révisé'],
  },
  {
    title: 'Vérifier la situation de travaux',
    description: 'Contrôler les quantités et les prix de la situation.',
    deliverables: ['Certificat de paiement', 'Tableau des quantités'],
  },
  {
    title: 'Compléter le dossier administratif',
    description: 'Réunir les pièces manquantes et les classer.',
    deliverables: ['Bordereau des pièces'],
  },
];

export const REJECTIONS = [
  'La référence au CCTP manque et deux valeurs sont à reprendre.',
  'Le document n’est pas signé par le vérificateur.',
  'Les coupes 3 et 4 ne correspondent pas aux plans indice B.',
  'La conclusion n’est pas justifiée : joindre les calculs.',
];
export const DECLINES = [
  'Déjà mobilisé sur le contrôle des pieux jusqu’à la fin du mois.',
  'Ce sujet relève de l’équipe hydraulique.',
];
export const OPINIONS = [
  'Travail conforme, je propose de valider.',
  'Conforme sous réserve de corriger la numérotation des annexes.',
];

export const ANALYSIS_ITEMS = [
  ['Ferraillage des semelles', 'NF EN 1992-1-1'],
  ['Béton C30/37 – formulation', 'NF EN 206'],
  ['Étanchéité des joints', 'Fascicule 74'],
  ['Plan de coffrage', 'CCTP art. 4.2'],
  ['Granulats 0/31,5', 'NF P 18-545'],
] as const;

export const TICKETS = [
  {
    type: 'BUG',
    subject: 'Le filtre par canal se vide au retour',
    priority: 'NORMALE',
    status: 'RESOLVED',
    description:
      'Quand je reviens de la fiche d’un effet, le filtre « Canal » est perdu.',
    answer: 'Corrigé dans la dernière version : le filtre est gardé.',
  },
  {
    type: 'BUG',
    subject: 'Impression du bordereau coupée à droite',
    priority: 'URGENTE',
    status: 'IN_PROGRESS',
    description:
      'La dernière colonne du bordereau est coupée à l’impression en A4.',
    answer: 'Nous reproduisons le problème, un correctif est en préparation.',
  },
  {
    type: 'QUESTION',
    subject: 'Comment déléguer mes validations ?',
    priority: 'NORMALE',
    status: 'CLOSED',
    description: 'Je pars en congé et je veux confier mes validations.',
    answer: 'Menu Délégations, puis « Nouvelle délégation ».',
  },
  {
    type: 'QUESTION',
    subject: 'Ajouter un type de correspondant',
    priority: 'NORMALE',
    status: 'OPEN',
    description: 'Qui peut ajouter le type « Bailleur de fonds » ?',
    answer: null,
  },
] as const;
