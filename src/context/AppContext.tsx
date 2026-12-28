"use client";

import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import type { User, Book, ReadingProgress, Post, ReadingGoal, Comment, Story, Shelf, BuddyRead, BuddyMessage, Notification } from '../types';
import { auth, db, isDemoMode, firebaseConfigError, simulateGoogleSignIn, signInWithGoogleReal } from '../lib/firebase';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { collection, doc, setDoc, getDoc, getDocs, query, where, orderBy, limit, deleteDoc, writeBatch } from 'firebase/firestore';
import { canDeletePost, diffSyncDocs, filterOwnedRecordsForSync, mergeProgressRows, FIRESTORE_QUERY_LIMITS } from '../lib/firestoreSync';
import { computeProgressTransition } from '../lib/progressUtils';
import { safeStorageGet, safeStorageRemove, safeStorageSet } from '../lib/storage';
import { clampGoalTarget, createUniqueId } from '../lib/idAndMath';
import { createNotificationRecord } from '../lib/notificationUtils';
import { logger } from '../lib/logger';

// Helper to recursively clean undefined values for Firestore
const cleanUndefined = <T,>(obj: T): T => {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj;
  const newObj: Record<string, unknown> = { ...(obj as Record<string, unknown>) };
  Object.keys(newObj).forEach((key) => {
    const val = newObj[key];
    if (val === undefined) {
      delete newObj[key];
    } else if (val !== null && typeof val === 'object') {
      if (Array.isArray(val)) {
        newObj[key] = val.map((item: unknown) =>
          item !== null && typeof item === 'object'
            ? cleanUndefined(item)
            : item
        );
      } else {
        newObj[key] = cleanUndefined(val);
      }
    }
  });
  return newObj as T;
};

const toFirestoreData = <T extends object>(obj: T): Record<string, unknown> =>
  cleanUndefined({ ...obj }) as Record<string, unknown>;

// Cross-user "recent reading activity" is bounded by date and row count.
const RECENT_PROGRESS_WINDOW_DAYS = 90;
const RECENT_PROGRESS_LIMIT = 50;

interface SyncableState {
  books: Book[];
  readingProgress: ReadingProgress[];
  goals: ReadingGoal[];
  posts: Post[];
  stories: Story[];
  shelves: Shelf[];
  buddyReads: BuddyRead[];
  buddyMessages: BuddyMessage[];
  notifications: Notification[];
}

// Docs the signed-in user syncs, keyed by collection. Shared by the baseline
// seeding and the outbound sync so both hash identical payloads.
const buildSyncDocs = (userId: string, state: SyncableState) => {
  const owned = filterOwnedRecordsForSync(userId, state);
  const toDoc = <T extends { id: string }>(item: T) => ({ id: item.id, data: toFirestoreData(item) });
  return {
    books: state.books.map(toDoc),
    progress: owned.readingProgress.map(toDoc),
    goals: owned.goals.map((g) => ({ id: `${g.userId}_${g.year}`, data: toFirestoreData(g) })),
    posts: owned.posts.map(toDoc),
    stories: owned.stories.map(toDoc),
    shelves: owned.shelves.map(toDoc),
    buddyReads: owned.buddyReads.map(toDoc),
    buddyMessages: owned.buddyMessages.map(toDoc),
    notifications: owned.notifications.map(toDoc),
  };
};

interface AppContextProps {
  currentUser: User;
  users: User[];
  books: Book[];
  readingProgress: ReadingProgress[];
  posts: Post[];
  goals: ReadingGoal[];
  isLoggedIn: boolean;
  viewedUser: User | null;
  setViewedUser: (user: User | null) => void;
  currentTab: string;
  setCurrentTab: (tab: string) => void;
  globalSearchQuery: string;
  setGlobalSearchQuery: (query: string) => void;
  selectedBookSuggestion: Book | null;
  setSelectedBookSuggestion: (book: Book | null) => void;
  selectedBook: Book | null;
  setSelectedBook: (book: Book | null) => void;
  previousTab: string;
  setPreviousTab: (tab: string) => void;
  viewBookDetails: (book: Book) => void;
  loginWithGoogle: () => Promise<void>;
  logout: () => Promise<void>;
  updateProgress: (bookId: string, page: number, status: ReadingProgress['status'], rating?: number, note?: string) => void;
  addPost: (type: 'QUOTE' | 'THOUGHT' | 'PROGRESS_UPDATE' | 'PHOTO', content: string, bookId?: string, page?: number, rating?: number, imageUrl?: string) => void;
  deletePost: (postId: string) => void;
  likePost: (postId: string) => void;
  addComment: (postId: string, commentContent: string) => void;
  setGoal: (targetBooks: number) => void;
  addBook: (title: string, author: string, totalPages: number, category: string, coverImage?: string) => Book | undefined;
  updateProfile: (updates: Partial<Omit<User, 'id'>>) => void;
  stories: Story[];
  addStory: (content: string, bookTitle?: string) => void;
  savedPostIds: string[];
  toggleSavePost: (postId: string) => void;
  isLoaded: boolean;
  shelves: Shelf[];
  addShelf: (name: string) => void;
  assignBookToShelves: (bookId: string, shelfIds: string[]) => void;
  buddyReads: BuddyRead[];
  buddyMessages: BuddyMessage[];
  startBuddyRead: (bookId: string, buddyUserId: string) => void;
  addBuddyMessage: (buddyReadId: string, content: string) => void;
  notifications: Notification[];
  unreadNotificationCount: number;
  markNotificationRead: (notificationId: string) => void;
  markAllNotificationsRead: () => void;
  followUser: (targetUserId: string) => void;
  isFollowing: (targetUserId: string) => boolean;
  loadProgressForUser: (userId: string) => Promise<void>;
  loadProgressForBooks: (bookIds: string[]) => Promise<void>;
  loadRecentProgress: () => Promise<void>;
  language: 'id' | 'en';
  setLanguage: (lang: 'id' | 'en') => void;
  actionError: string | null;
  clearActionError: () => void;
  toast: { message: string; type: 'success' | 'error' | 'info' } | null;
  showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  clearToast: () => void;
}

const AppContext = createContext<AppContextProps | undefined>(undefined);

// Guest User Default
const GUEST_USER: User = {
  id: 'guest',
  username: 'guest',
  displayName: 'Pengunjung',
  avatar: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=150&h=150&q=80',
  bio: 'Silakan masuk dengan Google untuk menyimpan data membaca.'
};

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [users, setUsers] = useState<User[]>([]);
  const [currentUser, setCurrentUser] = useState<User>(GUEST_USER);
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [isLoaded, setIsLoaded] = useState(false);
  const [language, setLanguageState] = useState<'id' | 'en'>('id');
  const [actionError, setActionError] = useState<string | null>(null);
  const clearActionError = () => setActionError(null);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' | 'info' } | null>(null);
  const clearToast = () => setToast(null);
  const showToast = (message: string, type: 'success' | 'error' | 'info' = 'info') => {
    setToast({ message, type });
  };

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  // Load language preference on load
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const savedLang = typeof window !== 'undefined' ? localStorage.getItem('akra_language') : null;
        if (savedLang === 'id' || savedLang === 'en') {
          setLanguageState(savedLang);
        }
      } catch {
        // Ignore storage access failures
      }
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  const setLanguage = (lang: 'id' | 'en') => {
    setLanguageState(lang);
    try {
      if (typeof window !== 'undefined') localStorage.setItem('akra_language', lang);
    } catch {
      // Ignore storage access failures
    }
  };
  
  // Browsing Profiles state
  const [viewedUser, setViewedUser] = useState<User | null>(null);

  // Routing state
  const [currentTab, setCurrentTab] = useState<string>('feed');
  const [globalSearchQuery, setGlobalSearchQuery] = useState<string>('');
  const [selectedBookSuggestion, setSelectedBookSuggestion] = useState<Book | null>(null);
  const [selectedBook, setSelectedBook] = useState<Book | null>(null);
  const [previousTab, setPreviousTab] = useState<string>('books');

  // Core App states
  const [books, setBooks] = useState<Book[]>([]);
  const [readingProgress, setReadingProgress] = useState<ReadingProgress[]>([]);
  const [posts, setPosts] = useState<Post[]>([]);
  const [goals, setGoals] = useState<ReadingGoal[]>([]);
  const [stories, setStories] = useState<Story[]>([]);
  const [savedPostIds, setSavedPostIds] = useState<string[]>([]);
  const [shelves, setShelves] = useState<Shelf[]>([]);
  const [buddyReads, setBuddyReads] = useState<BuddyRead[]>([]);
  const [buddyMessages, setBuddyMessages] = useState<BuddyMessage[]>([]);
  const [notifications, setNotifications] = useState<Notification[]>([]);

  // Payload last written (or read) per Firestore doc, scoped to the user it
  // belongs to.
  const firestoreSyncRef = useRef<{ userId: string; docs: Record<string, Map<string, string>> }>({
    userId: '',
    docs: {},
  });

  // Progress scopes already fetched, so revisiting a profile or book does not
  // query again.
  const progressScopesRef = useRef<Set<string>>(new Set());

  const viewBookDetails = (book: Book) => {
    setPreviousTab(currentTab === 'book-details' ? previousTab : currentTab);
    setSelectedBook(book);
    setCurrentTab('book-details');
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('book', book.id);
      url.searchParams.set('title', book.title);
      url.searchParams.set('author', book.author);
      window.history.replaceState({}, '', url.toString());
    }
  };

  useEffect(() => {
    if (!isLoaded || typeof window === 'undefined') return;
    const searchParams = new URLSearchParams(window.location.search);
    const sharedBookId = searchParams.get('book');
    if (!sharedBookId) return;
    const matched = books.find((b) => b.id === sharedBookId);
    const sharedBook: Book = matched || {
      id: sharedBookId,
      title: searchParams.get('title') || 'Buku Pilihan',
      author: searchParams.get('author') || 'Penulis',
      coverImage: 'https://images.unsplash.com/photo-1543002588-bfa74002ed7e?auto=format&fit=crop&w=300&q=80',
      totalPages: 200,
    };
    const timer = setTimeout(() => {
      setSelectedBook(sharedBook);
      setCurrentTab('book-details');
    }, 0);
    return () => clearTimeout(timer);
  }, [isLoaded]);

  // 3. Per-slice LocalStorage persistence (avoids re-serializing all 10 keys on unrelated updates)
  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_books`, books);
  }, [books, currentUser.id, isLoaded]);

  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_progress`, readingProgress);
  }, [readingProgress, currentUser.id, isLoaded]);

  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_posts`, posts);
  }, [posts, currentUser.id, isLoaded]);

  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_goals`, goals);
  }, [goals, currentUser.id, isLoaded]);

  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_stories`, stories);
  }, [stories, currentUser.id, isLoaded]);

  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_saved_bookmarks`, savedPostIds);
  }, [savedPostIds, currentUser.id, isLoaded]);

  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_shelves`, shelves);
  }, [shelves, currentUser.id, isLoaded]);

  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_buddy_reads`, buddyReads);
  }, [buddyReads, currentUser.id, isLoaded]);

  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_buddy_messages`, buddyMessages);
  }, [buddyMessages, currentUser.id, isLoaded]);

  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest') return;
    safeStorageSet(`akra_${currentUser.id}_notifications`, notifications);
  }, [notifications, currentUser.id, isLoaded]);

  // Sync from Firestore
  const syncDataFromFirestore = async (userId: string, userObj: User) => {
    const firestoreDb = db;
    if (!firestoreDb) return;
    try {
      // 1. Fetch Logged In User Profile from Firestore
      const userDocRef = doc(firestoreDb, 'users', userId);
      const userDocSnap = await getDoc(userDocRef);
      let finalUser = userObj;
      if (userDocSnap.exists()) {
        finalUser = userDocSnap.data() as User;
        setCurrentUser(finalUser);
      } else {
        // First time logging in, save the profile
        await setDoc(userDocRef, toFirestoreData(userObj));
        setCurrentUser(userObj);
      }
      setIsLoggedIn(true);

      const booksQuery = query(collection(firestoreDb, 'books'), limit(FIRESTORE_QUERY_LIMITS.books));
      const usersQuery = query(collection(firestoreDb, 'users'), limit(FIRESTORE_QUERY_LIMITS.users));
      // Only the signed-in member's rows; others load per user, per book or by recency.
      const progressQuery = query(collection(firestoreDb, 'progress'), where('userId', '==', userId));
      const goalsQuery = query(
        collection(firestoreDb, 'goals'),
        where('userId', '==', userId),
        limit(FIRESTORE_QUERY_LIMITS.goals)
      );
      const postsQuery = query(
        collection(firestoreDb, 'posts'),
        orderBy('createdAt', 'desc'),
        limit(FIRESTORE_QUERY_LIMITS.posts)
      );
      const storiesQuery = query(collection(firestoreDb, 'stories'), limit(FIRESTORE_QUERY_LIMITS.stories));
      const shelvesQuery = query(collection(firestoreDb, 'shelves'), limit(FIRESTORE_QUERY_LIMITS.shelves));
      const buddyReadsQuery = query(
        collection(firestoreDb, 'buddyReads'),
        where('userIds', 'array-contains', userId),
        limit(FIRESTORE_QUERY_LIMITS.buddyReads)
      );
      const buddyMessagesQuery = query(
        collection(firestoreDb, 'buddyMessages'),
        limit(FIRESTORE_QUERY_LIMITS.buddyMessages)
      );
      const notificationsQuery = query(
        collection(firestoreDb, 'notifications'),
        where('userId', '==', userId),
        limit(FIRESTORE_QUERY_LIMITS.notifications)
      );

      const [
        booksSnap,
        usersSnap,
        progressSnap,
        goalsSnap,
        postsSnap,
        storiesSnap,
        shelvesSnap,
        buddyReadsSnap,
        buddyMessagesSnap,
        notificationsSnap,
      ] = await Promise.all([
        getDocs(booksQuery),
        getDocs(usersQuery),
        getDocs(progressQuery),
        getDocs(goalsQuery),
        getDocs(postsQuery),
        getDocs(storiesQuery),
        getDocs(shelvesQuery),
        getDocs(buddyReadsQuery),
        getDocs(buddyMessagesQuery),
        getDocs(notificationsQuery),
      ]);

      const booksList: Book[] = [];
      booksSnap.forEach((docSnap) => {
        booksList.push(docSnap.data() as Book);
      });
      setBooks(booksList);

      const usersList: User[] = [];
      usersSnap.forEach((docSnap) => {
        usersList.push(docSnap.data() as User);
      });
      setUsers(usersList);

      const progressList: ReadingProgress[] = [];
      progressSnap.forEach((docSnap) => {
        progressList.push(docSnap.data() as ReadingProgress);
      });
      // Keep other members' rows that were loaded while this read was in flight.
      setReadingProgress((prev) => [...prev.filter((p) => p.userId !== userId), ...progressList]);
      progressScopesRef.current.add(`user:${userId}`);

      const goalsList: ReadingGoal[] = [];
      goalsSnap.forEach((docSnap) => {
        goalsList.push(docSnap.data() as ReadingGoal);
      });
      setGoals(goalsList);

      const postsList: Post[] = [];
      postsSnap.forEach((docSnap) => {
        postsList.push(docSnap.data() as Post);
      });
      setPosts(postsList);

      const storiesList: Story[] = [];
      storiesSnap.forEach((docSnap) => {
        storiesList.push(docSnap.data() as Story);
      });
      setStories(storiesList);

      const shelvesList: Shelf[] = [];
      shelvesSnap.forEach((docSnap) => {
        shelvesList.push(docSnap.data() as Shelf);
      });
      setShelves(shelvesList);

      const buddyReadsList: BuddyRead[] = [];
      buddyReadsSnap.forEach((docSnap) => {
        buddyReadsList.push(docSnap.data() as BuddyRead);
      });
      setBuddyReads(buddyReadsList);

      const buddyMessagesList: BuddyMessage[] = [];
      buddyMessagesSnap.forEach((docSnap) => {
        buddyMessagesList.push(docSnap.data() as BuddyMessage);
      });
      setBuddyMessages(buddyMessagesList);

      const notificationsList: Notification[] = [];
      notificationsSnap.forEach((docSnap) => {
        notificationsList.push(docSnap.data() as Notification);
      });
      setNotifications(notificationsList);

      // All of the above is already stored remotely: record it as the sync
      // baseline so the outbound sync does not echo it back.
      const fetchedDocs = buildSyncDocs(userId, {
        books: booksList,
        readingProgress: progressList,
        goals: goalsList,
        posts: postsList,
        stories: storiesList,
        shelves: shelvesList,
        buddyReads: buddyReadsList,
        buddyMessages: buddyMessagesList,
        notifications: notificationsList,
      });
      const baseline: Record<string, Map<string, string>> = {};
      for (const [name, docs] of Object.entries(fetchedDocs)) {
        baseline[name] = diffSyncDocs(undefined, docs).next;
      }
      firestoreSyncRef.current = { userId, docs: baseline };
    } catch (e) {
      logger.warn('firestore.inbound_sync_fallback', { error: e });
      const prefix = `akra_${userId}_`;
      setBooks(safeStorageGet<Book[]>(`${prefix}books`, []));
      setReadingProgress(safeStorageGet<ReadingProgress[]>(`${prefix}progress`, []));
      setGoals(safeStorageGet<ReadingGoal[]>(`${prefix}goals`, []));
      setPosts(safeStorageGet<Post[]>(`${prefix}posts`, []));
      setStories(safeStorageGet<Story[]>(`${prefix}stories`, []));
      setSavedPostIds(safeStorageGet<string[]>(`${prefix}saved_bookmarks`, []));
      setShelves(safeStorageGet<Shelf[]>(`${prefix}shelves`, []));
      setBuddyReads(safeStorageGet<BuddyRead[]>(`${prefix}buddy_reads`, []));
      setBuddyMessages(safeStorageGet<BuddyMessage[]>(`${prefix}buddy_messages`, []));
      setNotifications(safeStorageGet<Notification[]>(`${prefix}notifications`, []));
    }
  };

  // Sync to Firestore via chunked writeBatch: only the current user's owned
  // documents whose payload changed since the last sync.
  const syncDataToFirestore = async () => {
    const firestoreDb = db;
    if (isDemoMode || !firestoreDb || currentUser.id === 'guest') return;

    // A different account owns a different baseline.
    if (firestoreSyncRef.current.userId !== currentUser.id) {
      firestoreSyncRef.current = { userId: currentUser.id, docs: {} };
    }
    const synced = firestoreSyncRef.current.docs;

    // Record every new baseline before the first await, so an overlapping run
    // neither writes a doc twice nor overwrites it with this older snapshot.
    const pending = Object.entries(
      buildSyncDocs(currentUser.id, {
        books,
        readingProgress,
        goals,
        posts,
        stories,
        shelves,
        buddyReads,
        buddyMessages,
        notifications,
      })
    ).map(([name, docs]) => {
      const { changed, next } = diffSyncDocs(synced[name], docs);
      synced[name] = next;
      return { name, changed, next };
    });

    const CHUNK_SIZE = 450;
    for (const { name, changed, next } of pending) {
      let committed = 0;
      try {
        while (committed < changed.length) {
          const chunk = changed.slice(committed, committed + CHUNK_SIZE);
          const batch = writeBatch(firestoreDb);
          for (const entry of chunk) {
            batch.set(doc(firestoreDb, name, entry.id), entry.data);
          }
          await batch.commit();
          committed += chunk.length;
        }
      } catch (e) {
        // Forget the uncommitted docs so the next state change retries them,
        // including in a newer baseline that still holds the same payload.
        for (const { id } of changed.slice(committed)) {
          const failedHash = next.get(id);
          next.delete(id);
          if (synced[name].get(id) === failedHash) synced[name].delete(id);
        }
        logger.error('firestore.outbound_sync_failed', { error: e, collection: name });
      }
    }
  };

  // 1. Listen to Real Firebase Auth (if not demo mode)
  useEffect(() => {
    if (isDemoMode) {
      const timer = setTimeout(() => {
        const parsed = safeStorageGet<User | null>('akra_current_user', null);
        if (parsed && typeof parsed === 'object' && parsed.id) {
          setCurrentUser(parsed);
          setIsLoggedIn(true);
        }
        setIsLoaded(true);
      }, 0);
      return () => clearTimeout(timer);
    }

    if (!auth) {
      const timer = setTimeout(() => {
        setIsLoaded(true);
      }, 0);
      return () => clearTimeout(timer);
    }

    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        const loggedUser: User = {
          id: firebaseUser.uid,
          username: firebaseUser.email?.split('@')[0] || 'user',
          displayName: firebaseUser.displayName || 'Google User',
          avatar: firebaseUser.photoURL || GUEST_USER.avatar,
          bio: 'Pengguna terverifikasi Google.'
        };
        setCurrentUser(loggedUser);
        setIsLoggedIn(true);
        await syncDataFromFirestore(firebaseUser.uid, loggedUser);
      } else {
        setCurrentUser(GUEST_USER);
        setIsLoggedIn(false);
        setReadingProgress([]);
        setPosts([]);
        setGoals([]);
        progressScopesRef.current = new Set();
      }
      setIsLoaded(true);
    });

    return () => unsubscribe();
  }, []);

  // 2. Load User Specific LocalStorage Data (Demo Mode & Fallback)
  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest' || !isDemoMode) return;

    const timer = setTimeout(() => {
      const prefix = `akra_${currentUser.id}_`;
      const savedBooks = safeStorageGet<Book[]>(`${prefix}books`, []);
      setBooks(Array.isArray(savedBooks) ? savedBooks : []);

      const savedProgress = safeStorageGet<ReadingProgress[]>(`${prefix}progress`, []);
      setReadingProgress(
        Array.isArray(savedProgress)
          ? savedProgress.filter((p) => !p.userId.startsWith('user_'))
          : []
      );

      const savedPosts = safeStorageGet<Post[]>(`${prefix}posts`, []);
      setPosts(
        Array.isArray(savedPosts)
          ? savedPosts.filter(
              (p) =>
                !(
                  p.userId.startsWith('user_') ||
                  ['Rachel Amanda', 'Dimas Aditya', 'Aditya Wibowo', 'Siti Rahma', 'Budi Santoso'].includes(p.userDisplayName) ||
                  p.content.includes("Kita tidak bisa mengendalikan hal eksternal") ||
                  p.content.includes("fiksi bersama")
                )
            )
          : []
      );

      const savedGoals = safeStorageGet<ReadingGoal[]>(`${prefix}goals`, []);
      setGoals(
        Array.isArray(savedGoals)
          ? savedGoals.filter((g) => !g.userId.startsWith('user_'))
          : []
      );

      const savedStories = safeStorageGet<Story[]>(`${prefix}stories`, []);
      setStories(
        Array.isArray(savedStories)
          ? savedStories.filter((s) => !s.userId.startsWith('user_'))
          : []
      );

      const savedBookmarks = safeStorageGet<string[]>(`${prefix}saved_bookmarks`, []);
      setSavedPostIds(Array.isArray(savedBookmarks) ? savedBookmarks : []);

      const savedShelves = safeStorageGet<Shelf[]>(`${prefix}shelves`, []);
      setShelves(Array.isArray(savedShelves) ? savedShelves : []);

      const savedBuddyReads = safeStorageGet<BuddyRead[]>(`${prefix}buddy_reads`, []);
      setBuddyReads(Array.isArray(savedBuddyReads) ? savedBuddyReads : []);

      const savedBuddyMessages = safeStorageGet<BuddyMessage[]>(`${prefix}buddy_messages`, []);
      setBuddyMessages(Array.isArray(savedBuddyMessages) ? savedBuddyMessages : []);

      const savedNotifications = safeStorageGet<Notification[]>(`${prefix}notifications`, []);
      setNotifications(Array.isArray(savedNotifications) ? savedNotifications : []);
    }, 0);

    return () => clearTimeout(timer);
  }, [currentUser, isLoaded]);

  // Debounced Firestore batch sync for synced collections
  useEffect(() => {
    if (!isLoaded || currentUser.id === 'guest' || isDemoMode || !db) return;
    const timer = setTimeout(() => {
      void syncDataToFirestore();
    }, 400);
    return () => clearTimeout(timer);
  }, [books, readingProgress, posts, goals, stories, shelves, buddyReads, buddyMessages, notifications, currentUser.id, isLoaded]);

  // Progress is never read as a whole collection. Rows are fetched for the
  // signed-in member, a browsed profile, a viewed book, or recent activity.
  const mergeProgress = useCallback((rows: ReadingProgress[]) => {
    setReadingProgress((prev) => mergeProgressRows(prev, rows, currentUser.id));
  }, [currentUser.id]);

  const loadProgressForUser = useCallback(async (targetUserId: string) => {
    const firestoreDb = db;
    if (isDemoMode || !firestoreDb || currentUser.id === 'guest') return;
    const key = `user:${targetUserId}`;
    if (progressScopesRef.current.has(key)) return;
    progressScopesRef.current.add(key);
    try {
      const snap = await getDocs(query(collection(firestoreDb, 'progress'), where('userId', '==', targetUserId)));
      mergeProgress(snap.docs.map((row) => row.data() as ReadingProgress));
    } catch (e) {
      progressScopesRef.current.delete(key);
      logger.warn('firestore.progress_load_failed', { error: e, scope: 'user' });
    }
  }, [currentUser.id, mergeProgress]);

  const loadProgressForBooks = useCallback(async (bookIds: string[]) => {
    const firestoreDb = db;
    if (isDemoMode || !firestoreDb || currentUser.id === 'guest' || bookIds.length === 0) return;
    // Firestore caps `in` at 30 values; library copies of one title rarely exceed it.
    const ids = bookIds.slice(0, 30);
    const key = `books:${[...ids].sort().join(',')}`;
    if (progressScopesRef.current.has(key)) return;
    progressScopesRef.current.add(key);
    try {
      const snap = await getDocs(query(collection(firestoreDb, 'progress'), where('bookId', 'in', ids)));
      mergeProgress(snap.docs.map((row) => row.data() as ReadingProgress));
    } catch (e) {
      progressScopesRef.current.delete(key);
      logger.warn('firestore.progress_load_failed', { error: e, scope: 'books' });
    }
  }, [currentUser.id, mergeProgress]);

  const loadRecentProgress = useCallback(async () => {
    const firestoreDb = db;
    if (isDemoMode || !firestoreDb || currentUser.id === 'guest') return;
    const key = 'recent';
    if (progressScopesRef.current.has(key)) return;
    progressScopesRef.current.add(key);
    try {
      const since = new Date(Date.now() - RECENT_PROGRESS_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
      const snap = await getDocs(
        query(
          collection(firestoreDb, 'progress'),
          where('updatedAt', '>=', since),
          orderBy('updatedAt', 'desc'),
          limit(RECENT_PROGRESS_LIMIT)
        )
      );
      mergeProgress(snap.docs.map((row) => row.data() as ReadingProgress));
    } catch (e) {
      progressScopesRef.current.delete(key);
      logger.warn('firestore.progress_load_failed', { error: e, scope: 'recent' });
    }
  }, [currentUser.id, mergeProgress]);

  // Autentikasi Actions
  const loginWithGoogle = async () => {
    if (isDemoMode) {
      const mockUser = await simulateGoogleSignIn();
      const loggedUser: User = {
        id: mockUser.uid,
        username: mockUser.email.split('@')[0],
        displayName: mockUser.displayName,
        avatar: mockUser.photoURL,
        bio: 'Pengguna Google (Simulasi Demo).'
      };
      setCurrentUser(loggedUser);
      setIsLoggedIn(true);
      safeStorageSet('akra_current_user', loggedUser);
    } else {
      if (!auth) {
        const msg = firebaseConfigError || 'Firebase Auth belum dikonfigurasi.';
        setActionError(msg);
        throw new Error(msg);
      }
      try {
        setActionError(null);
        await signInWithGoogleReal();
      } catch (err) {
        logger.error('auth.google_signin_failed', { error: err });
        setActionError('Gagal masuk dengan Google. Silakan coba lagi.');
        throw err;
      }
    }
  };

  const logout = async () => {
    if (isDemoMode) {
      setCurrentUser(GUEST_USER);
      setIsLoggedIn(false);
      safeStorageRemove('akra_current_user');
      setViewedUser(null);
      setReadingProgress([]);
      setPosts([]);
      setGoals([]);
    } else if (auth) {
      try {
        await signOut(auth);
      } catch (err) {
        logger.error('auth.google_signout_failed', { error: err });
        setActionError('Gagal keluar dari akun. Silakan coba lagi.');
      }
    }
  };

  const emitNotification = (
    recipientUserId: string,
    type: Notification['type'],
    message: string,
    extra: { postId?: string; bookTitle?: string } = {}
  ) => {
    const draft = createNotificationRecord({
      recipientUserId,
      actor: currentUser,
      type,
      message,
      postId: extra.postId,
      bookTitle: extra.bookTitle,
      id: createUniqueId('notif'),
    });
    if (draft) {
      setNotifications((prev) => [draft, ...prev]);
    }
  };

  // Actions
  const updateProgress = (bookId: string, page: number, status: ReadingProgress['status'], rating?: number, note?: string) => {
    if (currentUser.id === 'guest') return;

    const { nextProgressList, finalPage, finalStatus, didNewlyComplete } =
      computeProgressTransition({
        prevProgress: readingProgress,
        books,
        userId: currentUser.id,
        bookId,
        page,
        status,
        rating,
        idFactory: () => createUniqueId('p'),
      });

    setReadingProgress(nextProgressList);

    if (didNewlyComplete) {
      updateGoalCompletedCount(1);
    }

    // Automatically create a post for progress update or completion
    const targetBook = books.find((b) => b.id === bookId);
    if (targetBook) {
      let displayStatus = finalStatus === 'COMPLETED'
        ? `Telah menyelesaikan membaca buku "${targetBook.title}"! 🎉`
        : `Mencapai halaman ${finalPage} dari ${targetBook.totalPages} untuk buku "${targetBook.title}"`;

      if (note && note.trim()) {
        displayStatus = `"${note.trim()}" — Catatan progres buku "${targetBook.title}" (Hal ${finalPage}/${targetBook.totalPages})`;
      }

      addPost(
        'PROGRESS_UPDATE',
        displayStatus,
        bookId,
        finalPage,
        rating
      );

      // Notify Buddy Read partners on reading progress / completion
      for (const br of buddyReads) {
        if (br.bookId === bookId && br.userIds.includes(currentUser.id)) {
          for (const partnerId of br.userIds) {
            if (partnerId !== currentUser.id) {
              emitNotification(
                partnerId,
                finalStatus === 'COMPLETED' ? 'COMPLETED' : 'PROGRESS',
                finalStatus === 'COMPLETED'
                  ? `menyelesaikan "${targetBook.title}".`
                  : `membaca hingga halaman ${finalPage} di "${targetBook.title}".`,
                { bookTitle: targetBook.title }
              );
            }
          }
        }
      }
    }
  };

  const updateGoalCompletedCount = (increment: number) => {
    setGoals((prev) =>
      prev.map((g) => {
        if (g.userId === currentUser.id && g.year === new Date().getFullYear()) {
          return {
            ...g,
            completedBooksCount: g.completedBooksCount + increment,
          };
        }
        return g;
      })
    );
  };

  const addPost = (type: 'QUOTE' | 'THOUGHT' | 'PROGRESS_UPDATE' | 'PHOTO', content: string, bookId?: string, page?: number, rating?: number, imageUrl?: string) => {
    if (currentUser.id === 'guest') return;

    const book = books.find((b) => b.id === bookId);
    const newPost: Post = {
      id: createUniqueId('post'),
      userId: currentUser.id,
      userDisplayName: currentUser.displayName,
      userAvatar: currentUser.avatar,
      type,
      bookId,
      bookTitle: book?.title,
      content,
      imageUrl,
      currentPage: page,
      totalPages: book?.totalPages,
      likes: [],
      comments: [],
      rating,
      createdAt: new Date().toISOString(),
    };

    setPosts((prev) => [newPost, ...prev]);
  };

  const deletePost = async (postId: string) => {
    const targetPost = posts.find((p) => p.id === postId);
    if (!canDeletePost(targetPost, currentUser.id)) return;

    setPosts((prev) => prev.filter((p) => p.id !== postId));
    if (!isDemoMode && currentUser.id !== 'guest' && db) {
      try {
        await deleteDoc(doc(db, 'posts', postId));
      } catch (e) {
        logger.error('firestore.delete_post_failed', { error: e, postId });
        setActionError('Gagal menghapus postingan dari server.');
      }
    }
  };

  const likePost = (postId: string) => {
    if (currentUser.id === 'guest') return;

    const targetPost = posts.find((p) => p.id === postId);
    const alreadyLiked = targetPost ? targetPost.likes.includes(currentUser.id) : false;

    setPosts((prev) =>
      prev.map((post) => {
        if (post.id === postId) {
          const isLiked = post.likes.includes(currentUser.id);
          const newLikes = isLiked
            ? post.likes.filter((id) => id !== currentUser.id)
            : [...post.likes, currentUser.id];
          return { ...post, likes: newLikes };
        }
        return post;
      })
    );

    if (targetPost && !alreadyLiked) {
      emitNotification(
        targetPost.userId,
        'LIKE',
        targetPost.bookTitle ? `menyukai postingan Anda tentang "${targetPost.bookTitle}".` : 'menyukai postingan Anda.',
        { postId: targetPost.id, bookTitle: targetPost.bookTitle }
      );
    }
  };

  const addComment = (postId: string, commentContent: string) => {
    if (currentUser.id === 'guest') return;
    if (!commentContent.trim()) return;

    const targetPost = posts.find((p) => p.id === postId);
    const newComment: Comment = {
      id: createUniqueId('comment'),
      userId: currentUser.id,
      displayName: currentUser.displayName,
      avatar: currentUser.avatar,
      content: commentContent,
      createdAt: new Date().toISOString(),
    };

    setPosts((prev) =>
      prev.map((post) => {
        if (post.id === postId) {
          return {
            ...post,
            comments: [...post.comments, newComment],
          };
        }
        return post;
      })
    );

    if (targetPost) {
      emitNotification(
        targetPost.userId,
        'COMMENT',
        targetPost.bookTitle ? `mengomentari postingan Anda di "${targetPost.bookTitle}".` : 'mengomentari postingan Anda.',
        { postId: targetPost.id, bookTitle: targetPost.bookTitle }
      );
    }
  };

  const setGoal = (targetBooks: number) => {
    if (currentUser.id === 'guest') return;

    const safeTargetBooks = clampGoalTarget(targetBooks);
    const currentYear = new Date().getFullYear();
    setGoals((prev) => {
      const existingIdx = prev.findIndex((g) => g.userId === currentUser.id && g.year === currentYear);
      const newGoals = [...prev];
      if (existingIdx > -1) {
        newGoals[existingIdx] = {
          ...newGoals[existingIdx],
          targetBooks: safeTargetBooks,
        };
      } else {
        newGoals.push({
          userId: currentUser.id,
          year: currentYear,
          targetBooks: safeTargetBooks,
          completedBooksCount: 0,
        });
      }
      return newGoals;
    });
  };

  const addBook = (title: string, author: string, totalPages: number, category: string, coverImage?: string) => {
    if (currentUser.id === 'guest') return undefined;

    const newBook: Book = {
      id: createUniqueId('b'),
      title,
      author,
      coverImage: coverImage || 'https://images.unsplash.com/photo-1543002588-bfa74002ed7e?auto=format&fit=crop&w=300&q=80',
      totalPages,
      category,
    };
    setBooks((prev) => [...prev, newBook]);
    return newBook;
  };

  const addStory = (content: string, bookTitle?: string) => {
    if (currentUser.id === 'guest') return;
    const newStory: Story = {
      id: createUniqueId('story'),
      userId: currentUser.id,
      userDisplayName: currentUser.displayName,
      userAvatar: currentUser.avatar,
      bookTitle,
      content,
      createdAt: new Date().toISOString(),
    };
    setStories((prev) => [newStory, ...prev]);
  };

  const toggleSavePost = (postId: string) => {
    if (currentUser.id === 'guest') return;
    setSavedPostIds((prev) => {
      const exists = prev.includes(postId);
      if (exists) {
        return prev.filter((id) => id !== postId);
      } else {
        return [...prev, postId];
      }
    });
  };

  const addShelf = (name: string) => {
    if (currentUser.id === 'guest') return;
    const newShelf: Shelf = {
      id: createUniqueId('shelf'),
      userId: currentUser.id,
      name,
      bookIds: []
    };
    setShelves((prev) => [...prev, newShelf]);
  };

  const assignBookToShelves = (bookId: string, shelfIds: string[]) => {
    setShelves((prev) =>
      prev.map((s) => {
        const isSelected = shelfIds.includes(s.id);
        const hasBook = s.bookIds.includes(bookId);
        
        if (isSelected && !hasBook) {
          return { ...s, bookIds: [...s.bookIds, bookId] };
        } else if (!isSelected && hasBook) {
          return { ...s, bookIds: s.bookIds.filter((id) => id !== bookId) };
        }
        return s;
      })
    );
  };

  const startBuddyRead = (bookId: string, buddyUserId: string) => {
    if (currentUser.id === 'guest') return;
    
    // Check if buddy read already exists for this book and these users
    const exists = buddyReads.some(
      (br) => br.bookId === bookId && br.userIds.includes(currentUser.id) && br.userIds.includes(buddyUserId)
    );
    if (exists) return;

    const newBuddyRead: BuddyRead = {
      id: createUniqueId('br'),
      userIds: [currentUser.id, buddyUserId],
      bookId,
      createdAt: new Date().toISOString()
    };

    setBuddyReads((prev) => [...prev, newBuddyRead]);

    const buddyBook = books.find((b) => b.id === bookId);
    emitNotification(
      buddyUserId,
      'BUDDY_READ',
      buddyBook
        ? `mengundang Anda membaca bersama "${buddyBook.title}".`
        : 'mengundang Anda untuk sesi Buddy Read.',
      { bookTitle: buddyBook?.title }
    );
  };

  const addBuddyMessage = (buddyReadId: string, content: string) => {
    if (currentUser.id === 'guest' || !content.trim()) return;
    
    const newMessage: BuddyMessage = {
      id: createUniqueId('bm'),
      buddyReadId,
      userId: currentUser.id,
      userDisplayName: currentUser.displayName,
      userAvatar: currentUser.avatar,
      content: content.trim(),
      createdAt: new Date().toISOString()
    };

    setBuddyMessages((prev) => [...prev, newMessage]);
  };

  const markNotificationRead = (notificationId: string) => {
    setNotifications((prev) =>
      prev.map((n) => (n.id === notificationId ? { ...n, isRead: true } : n))
    );
  };

  const markAllNotificationsRead = () => {
    setNotifications(prev => prev.map(n => ({ ...n, isRead: true })));
  };

  const followUser = (targetUserId: string) => {
    if (currentUser.id === 'guest' || currentUser.id === targetUserId) return;

    const alreadyFollowing = (currentUser.followingIds || []).includes(targetUserId);

    // Update currentUser
    const updatedCurrentUser = {
      ...currentUser,
      followingIds: alreadyFollowing
        ? (currentUser.followingIds || []).filter(id => id !== targetUserId)
        : [...(currentUser.followingIds || []), targetUserId]
    };
    setCurrentUser(updatedCurrentUser);
    if (isDemoMode) {
      safeStorageSet('akra_current_user', updatedCurrentUser);
    }

    // Update target user in users list
    setUsers(prev => prev.map(u => {
      if (u.id === currentUser.id) return updatedCurrentUser;
      if (u.id === targetUserId) {
        return {
          ...u,
          followerIds: alreadyFollowing
            ? (u.followerIds || []).filter(id => id !== currentUser.id)
            : [...(u.followerIds || []), currentUser.id]
        };
      }
      return u;
    }));
  };

  const isFollowing = (targetUserId: string): boolean => {
    return (currentUser.followingIds || []).includes(targetUserId);
  };

  const updateProfile = async (updates: Partial<Omit<User, 'id'>>) => {
    if (currentUser.id === 'guest') return;

    const updatedUser = { ...currentUser, ...updates };
    setCurrentUser(updatedUser);

    if (isDemoMode) {
      safeStorageSet('akra_current_user', updatedUser);
    } else if (db) {
      const firestoreDb = db;
      try {
        await setDoc(doc(firestoreDb, 'users', currentUser.id), toFirestoreData(updatedUser));
      } catch (e) {
        logger.error('firestore.save_profile_failed', { error: e });
        setActionError('Gagal menyimpan perubahan profil ke server.');
      }
    }

    // Update in users list
    setUsers((prev) =>
      prev.map((u) => (u.id === currentUser.id ? { ...u, ...updates } : u))
    );

    // Update posts and comments to reflect new profile info
    setPosts((prev) =>
      prev.map((post) => {
        const updatedPost = { ...post };
        if (post.userId === currentUser.id) {
          if (updates.displayName) updatedPost.userDisplayName = updates.displayName;
          if (updates.avatar) updatedPost.userAvatar = updates.avatar;
        }
        updatedPost.comments = post.comments.map((comment) => {
          if (comment.userId === currentUser.id) {
            const updatedComment = { ...comment };
            if (updates.displayName) updatedComment.displayName = updates.displayName;
            if (updates.avatar) updatedComment.avatar = updates.avatar;
            return updatedComment;
          }
          return comment;
        });
        return updatedPost;
      })
    );
  };

  const unreadNotificationCount = useMemo(
    () => notifications.filter((n) => !n.isRead).length,
    [notifications]
  );

  const contextValue = useMemo<AppContextProps>(
    () => ({
      currentUser,
      users,
      books,
      readingProgress,
      posts,
      goals,
      isLoggedIn,
      viewedUser,
      setViewedUser,
      currentTab,
      setCurrentTab,
      globalSearchQuery,
      setGlobalSearchQuery,
      selectedBookSuggestion,
      setSelectedBookSuggestion,
      selectedBook,
      setSelectedBook,
      previousTab,
      setPreviousTab,
      viewBookDetails,
      loginWithGoogle,
      logout,
      updateProgress,
      addPost,
      deletePost,
      likePost,
      addComment,
      setGoal,
      addBook,
      updateProfile,
      stories,
      addStory,
      savedPostIds,
      toggleSavePost,
      isLoaded,
      shelves,
      addShelf,
      assignBookToShelves,
      buddyReads,
      buddyMessages,
      startBuddyRead,
      addBuddyMessage,
      notifications,
      unreadNotificationCount,
      markNotificationRead,
      markAllNotificationsRead,
      followUser,
      isFollowing,
      loadProgressForUser,
      loadProgressForBooks,
      loadRecentProgress,
      language,
      setLanguage,
      actionError,
      clearActionError,
      toast,
      showToast,
      clearToast,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      currentUser,
      users,
      books,
      readingProgress,
      posts,
      goals,
      isLoggedIn,
      viewedUser,
      currentTab,
      globalSearchQuery,
      selectedBookSuggestion,
      selectedBook,
      previousTab,
      stories,
      savedPostIds,
      isLoaded,
      shelves,
      buddyReads,
      buddyMessages,
      notifications,
      unreadNotificationCount,
      loadProgressForUser,
      loadProgressForBooks,
      loadRecentProgress,
      language,
      actionError,
      toast,
    ]
  );

  return (
    <AppContext.Provider value={contextValue}>
      {children}
    </AppContext.Provider>
  );
};

export { translations } from '../lib/i18n';

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};
