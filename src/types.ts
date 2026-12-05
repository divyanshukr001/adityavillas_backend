export interface Room {
  id: string;
  name: string;
  tagline: string;
  price: number;
  priceUnit: string;
  capacity: number;
  bedType: string;
  sizeSqFt: string;
  view: string;
  description: string;
  facilities: string[];
  photos: string[];
  isAvailable: boolean;
  isPublished: boolean;
  displayOrder: number;
  updatedAt: string;
}

export interface GalleryItem {
  id: string;
  imageUrl: string;
  title: string;
  category: string;
  caption: string;
  displayOrder: number;
  createdAt: string;
}

export interface Offer {
  id: string;
  badge: string;
  title: string;
  description: string;
  validUntil: string;
  isActive: boolean;
  createdAt: string;
}

export interface FacilityItem {
  id: string;
  name: string;
  category: string;
  description: string;
  icon: string;
  imageUrl: string;
  displayOrder: number;
}

export interface AboutHighlight {
  title: string;
  description: string;
}

export interface SiteContent {
  brandName: string;
  tagline: string;
  currencySymbol: string;
  defaultPriceUnit: string;
  heroEyebrow: string;
  heroTitle: string;
  heroSubtitle: string;
  heroImageUrl: string;
  heroPrimaryCtaLabel: string;
  heroSecondaryCtaLabel: string;
  roomsSectionTitle: string;
  roomsSectionSubtitle: string;
  facilitiesSectionTitle: string;
  facilitiesSectionSubtitle: string;
  gallerySectionTitle: string;
  gallerySectionSubtitle: string;
  aboutTitle: string;
  aboutSubtitle: string;
  aboutDescription: string;
  aboutImageUrl: string;
  aboutHighlights: AboutHighlight[];
  contactPhone: string;
  whatsappNumber: string;
  whatsappDefaultMessage: string;
  contactEmail: string;
  address: string;
  mapUrl: string;
  inquiryHours: string;
  checkInNote: string;
  footerNote: string;
  updatedAt: string;
}

export interface SiteState {
  rooms: Room[];
  gallery: GalleryItem[];
  offers: Offer[];
  facilities: FacilityItem[];
  content: SiteContent;
  version: number;
}
