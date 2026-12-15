import { LinearGradient } from "expo-linear-gradient";
import { router } from "expo-router";
import React, { useMemo, useState } from "react";
import DateTimePicker from "@react-native-community/datetimepicker";
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useAuth } from "../../src/auth-context";
import { AnimatedScreen } from "../../src/components/AnimatedScreen";
import Icon from "../../src/Icon";
import { getPaymentsByDate, getISOWeekString } from "../../src/repository";
import { colors } from "../../src/theme";
import { useTheme } from "../../src/theme-context";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { collection, query, where, getDocs } from 'firebase/firestore';
import { db } from '../../src/firebase';
import { getLoanDistributedAmount, getLoanPrincipalAmount, getRenewalCashMovement, isCashCollectionPayment, isRealCollectionPayment, toMillis, startOfDay, formatLoanDisbursementWeekCell } from "../../src/business-logic";
import { selectCurrentCustomerIds } from "../../src/customer-number-assignments";

// Lazy load heavy XLSX library
let XLSX: any = null;
async function loadXLSX() {
  if (!XLSX) {
    XLSX = await import('xlsx-js-style');
  }
  return XLSX;
}

function formatDateInput(ts: number) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = `${d.getMonth() + 1}`.padStart(2, "0");
  const day = `${d.getDate()}`.padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDateWithDay(ts: number) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = `${d.getMonth() + 1}`.padStart(2, "0");
  const day = `${d.getDate()}`.padStart(2, "0");
  const dayName = d.toLocaleDateString('en-US', { weekday: 'short' });
  return `${dayName}, ${y}-${m}-${day}`;
}

function parseDateInput(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(year, monthIndex, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== monthIndex ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date.getTime();
}

function formatFilenameDate(ts: number) {
  const d = new Date(ts);
  return `${d.getDate()}-${d.getMonth() + 1}-${String(d.getFullYear()).slice(-2)}`;
}

function getVillageScheduleAtTime(village: any, ts: number): { dayOfWeek: string; shift: string } | null {
  if (!village) return null;
  const time = toMillis(ts);
  if (Array.isArray(village.routeHistory) && village.routeHistory.length > 0) {
    const segment = village.routeHistory.find((seg: any) => {
      const from = toMillis(seg.fromDate);
      const to = seg.toDate === null || seg.toDate === undefined ? Number.MAX_SAFE_INTEGER : toMillis(seg.toDate);
      return time >= from && time < to;
    });
    if (segment) {
      return { dayOfWeek: segment.dayOfWeek, shift: segment.shift };
    }
  }
  return { dayOfWeek: village.dayOfWeek || "", shift: village.shift || "" };
}

function isVillageOnDayShiftInPeriod(village: any, day: string, shift: string, startTs: number, endTs: number): boolean {
  if (Array.isArray(village.routeHistory) && village.routeHistory.length > 0) {
    return village.routeHistory.some((seg: any) => {
      if (seg.dayOfWeek !== day || seg.shift !== shift) return false;
      const from = toMillis(seg.fromDate);
      const to = seg.toDate === null || seg.toDate === undefined ? Number.MAX_SAFE_INTEGER : toMillis(seg.toDate);
      return Math.max(from, startTs) <= Math.min(to, endTs);
    });
  }
  return village.dayOfWeek === day && village.shift === shift;
}

const BUSINESS_START_DATE = new Date(2026, 3, 1).getTime(); // April 1, 2026

function getCollectionWeekStart(startDate: number, dayName: string): number {
  const dayMap: Record<string, number> = {
    Sunday: 0,
    Monday: 1,
    Tuesday: 2,
    Wednesday: 3,
    Thursday: 4,
    Friday: 5,
    Saturday: 6,
  };
  const targetDay = dayMap[dayName];
  const d = new Date(startDate);
  d.setHours(0, 0, 0, 0);
  while (targetDay !== undefined && d.getDay() !== targetDay) {
    d.setDate(d.getDate() - 1);
  }
  return d.getTime();
}

export function getCollectionDatesForVillage(village: any, reportEnd: number): number[] {
  const candidates: { date: number; dayOfWeek: string; shift: string; segmentIndex: number }[] = [];
  const dayMap: Record<string, number> = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };
  
  // 1. Get all history segments
  const segments = Array.isArray(village.routeHistory) && village.routeHistory.length > 0
    ? [...village.routeHistory].sort((a: any, b: any) => toMillis(a.fromDate) - toMillis(b.fromDate))
    : [{ dayOfWeek: village.dayOfWeek, shift: village.shift, fromDate: BUSINESS_START_DATE, toDate: null }];
  
  // Adjust the first segment's fromDate if it is 0 or less
  if (toMillis(segments[0].fromDate) <= 0) {
    segments[0].fromDate = BUSINESS_START_DATE;
  }
  
  // 2. Generate candidate collection dates for each segment
  segments.forEach((seg: any, segIdx: number) => {
    const from = toMillis(seg.fromDate);
    const to = seg.toDate === null || seg.toDate === undefined ? Number.MAX_SAFE_INTEGER : toMillis(seg.toDate);
    
    // Find the Monday of the week containing 'from'
    let currMonday = getCollectionWeekStart(from, 'Monday');
    
    while (currMonday < to && currMonday <= reportEnd) {
      const targetDay = dayMap[seg.dayOfWeek];
      if (targetDay !== undefined) {
        const offset = targetDay === 0 ? 6 : targetDay - 1;
        const targetDate = currMonday + offset * 24 * 60 * 60 * 1000;
        
        // Check if targetDate falls within the segment's active range [from, to)
        if (targetDate >= from && targetDate < to && targetDate <= reportEnd) {
          candidates.push({
            date: targetDate,
            dayOfWeek: seg.dayOfWeek,
            shift: seg.shift,
            segmentIndex: segIdx
          });
        }
      }
      currMonday += 7 * 24 * 60 * 60 * 1000;
    }
  });
  
  // Sort candidates by date
  candidates.sort((a, b) => a.date - b.date);
  
  // 3. Group candidates by week start (Monday) and select the latest segment's candidate for each week
  const weeksMap = new Map<number, typeof candidates>();
  candidates.forEach((cand) => {
    const monday = getCollectionWeekStart(cand.date, 'Monday');
    if (!weeksMap.has(monday)) {
      weeksMap.set(monday, []);
    }
    weeksMap.get(monday)!.push(cand);
  });

  const printedDates: number[] = [];
  const sortedMondays = Array.from(weeksMap.keys()).sort((a, b) => a - b);
  sortedMondays.forEach((monday) => {
    const weekCands = weeksMap.get(monday)!;
    // Sort by segmentIndex descending so the latest segment comes first
    weekCands.sort((a, b) => b.segmentIndex - a.segmentIndex);
    printedDates.push(weekCands[0].date);
  });
  
  return printedDates;
}


export default function ReportsScreen() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [fromDate, setFromDate] = useState(formatDateInput(Date.now() - 7 * 24 * 60 * 60 * 1000)); // 7 days ago
  const [toDate, setToDate] = useState(formatDateInput(Date.now())); // Today
  const [showFromPicker, setShowFromPicker] = useState(false);
  const [showToPicker, setShowToPicker] = useState(false);
  const [tempFromDate, setTempFromDate] = useState(new Date());
  const [tempToDate, setTempToDate] = useState(new Date());
  const [reportData, setReportData] = useState<any[]>([]);
  const [showReportModal, setShowReportModal] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [reportSummary, setReportSummary] = useState({
    totalAmount: 0,
    totalPayments: 0,
    cashPayments: 0,
    phonePayments: 0,
    duePayments: 0,
  });

  // Day Report state
  const [showDayReportModal, setShowDayReportModal] = useState(false);
  const [dayReportDate, setDayReportDate] = useState(formatDateInput(Date.now()));
  const [dayReportShift, setDayReportShift] = useState<"Morning" | "Evening">("Morning");
  const [showDayDatePicker, setShowDayDatePicker] = useState(false);
  const [tempDayDate, setTempDayDate] = useState(new Date());
  const [dayReportData, setDayReportData] = useState({
    cashCollection: 0,
    phoneCollection: 0,
    totalCollection: 0,
    totalDistributed: 0,
    paymentCount: 0,
  });
  const [showDayReportResult, setShowDayReportResult] = useState(false);
  const [dayReportLoading, setDayReportLoading] = useState(false);

  // Totals Report state
  const [showTotalsModal, setShowTotalsModal] = useState(false);
  const [totalsFromDate, setTotalsFromDate] = useState(formatDateInput(Date.now() - 7 * 24 * 60 * 60 * 1000));
  const [totalsToDate, setTotalsToDate] = useState(formatDateInput(Date.now()));
  const [showTotalsFromPicker, setShowTotalsFromPicker] = useState(false);
  const [showTotalsToPicker, setShowTotalsToPicker] = useState(false);
  const [tempTotalsFromDate, setTempTotalsFromDate] = useState(new Date());
  const [tempTotalsToDate, setTempTotalsToDate] = useState(new Date());
  const [totalsData, setTotalsData] = useState<any[]>([]);
  const [totalsLoading, setTotalsLoading] = useState(false);

  const canGenerate = useMemo(() => {
    const from = parseDateInput(fromDate);
    const to = parseDateInput(toDate);
    return from && to && from <= to;
  }, [fromDate, toDate]);

  const generateReport = async () => {
    if (!user || !canGenerate) return;
    
    setIsGenerating(true);
    try {
      const from = parseDateInput(fromDate);
      const to = parseDateInput(toDate);
      
      const data = await getPaymentsByDate(user.uid, startOfDay(from!), startOfDay(to! + 24 * 60 * 60 * 1000 - 1));
      
      // Calculate summary
      const summary = {
        totalAmount: data.reduce((sum, p) => sum + p.amountPaid, 0),
        totalPayments: data.length,
        cashPayments: data.filter(p => p.paymentMode === "CASH").length,
        phonePayments: data.filter(p => p.paymentMode === "PHONE").length,
        duePayments: data.filter(p => p.paymentType === "DUE").length,
      };
      
      setReportSummary(summary);
      setReportData(data.sort((a, b) => b.paymentDate - a.paymentDate));
      setShowReportModal(true);
    } catch {
      // Error handled by alert
    } finally {
      setIsGenerating(false);
    }
  };

  const exportToCSV = async () => {
    if (reportData.length === 0) return;
    
    try {
      const XLSX = await loadXLSX();
      // Create Excel workbook
      const wb = XLSX.utils.book_new();
      
      // Group same-day payments per customer so that split payments
      // (e.g. Rs.300 Cash + Rs.200 PhonePe on the same day) appear as
      // one row showing the combined total (Rs.500, Mode: CASH+PHONE).
      const groupedPayments = new Map<string, any>();
      for (const p of reportData) {
        const d = new Date(p.paymentDate);
        d.setHours(0, 0, 0, 0);
        const key = `${p.customerId ?? 'unknown'}_${d.getTime()}`;
        if (groupedPayments.has(key)) {
          const g = groupedPayments.get(key);
          g.amountPaid += (p.amountPaid || 0);
          if (g.paymentMode !== p.paymentMode) {
            g.paymentMode = 'CASH+PHONE';
          }
        } else {
          groupedPayments.set(key, { ...p, amountPaid: p.amountPaid || 0 });
        }
      }
      
      // Create worksheet with merged payment data
      const paymentData = Array.from(groupedPayments.values())
        .sort((a, b) => b.paymentDate - a.paymentDate)
        .map(p => ({
          'Date': new Date(p.paymentDate).toLocaleDateString('en-US', { 
            year: 'numeric', 
            month: '2-digit', 
            day: '2-digit' 
          }),
          'Amount': p.amountPaid,
          'Type': p.paymentType,
          'Mode': p.paymentMode,
          'Customer ID': p.customerId || '',
        }));
      
      // Add payment data worksheet
      const wsPayments = XLSX.utils.json_to_sheet(paymentData);
      XLSX.utils.book_append_sheet(wb, wsPayments, 'Payments');
      
      // Create summary worksheet
      const summaryData = [
        { 'Metric': 'Total Payments', 'Value': reportSummary.totalPayments },
        { 'Metric': 'Total Amount', 'Value': `Rs.${reportSummary.totalAmount.toFixed(2)}` },
        { 'Metric': 'Cash Payments', 'Value': reportSummary.cashPayments },
        { 'Metric': 'Phone Payments', 'Value': reportSummary.phonePayments },
        { 'Metric': 'Due Payments', 'Value': reportSummary.duePayments },
        { 'Metric': 'Report Generated', 'Value': new Date().toLocaleString() },
        { 'Metric': 'Report Period', 'Value': `${fromDate} to ${toDate}` }
      ];
      
      const wsSummary = XLSX.utils.json_to_sheet(summaryData);
      XLSX.utils.book_append_sheet(wb, wsSummary, 'Summary');
      
      // Create chart data worksheet
      const chartData = [
        { 'Payment Type': 'Cash', 'Count': reportSummary.cashPayments, 'Amount': reportData.filter(p => p.paymentMode === 'CASH').reduce((sum, p) => sum + p.amountPaid, 0) },
        { 'Payment Type': 'Phone', 'Count': reportSummary.phonePayments, 'Amount': reportData.filter(p => p.paymentMode === 'PHONE').reduce((sum, p) => sum + p.amountPaid, 0) },
        { 'Payment Type': 'Regular', 'Count': reportData.filter(p => p.paymentType === 'REGULAR').length, 'Amount': reportData.filter(p => p.paymentType === 'REGULAR').reduce((sum, p) => sum + p.amountPaid, 0) },
        { 'Payment Type': 'Due', 'Count': reportSummary.duePayments, 'Amount': reportData.filter(p => p.paymentType === 'DUE').reduce((sum, p) => sum + p.amountPaid, 0) },
        { 'Payment Type': 'Renewal Closure', 'Count': reportData.filter(p => p.paymentType === 'RENEWAL_CLOSURE').length, 'Amount': reportData.filter(p => p.paymentType === 'RENEWAL_CLOSURE').reduce((sum, p) => sum + p.amountPaid, 0) }
      ];
      
      const wsChart = XLSX.utils.json_to_sheet(chartData);
      XLSX.utils.book_append_sheet(wb, wsChart, 'Charts Data');
      
      // Generate Excel file as base64
      const excelBuffer = XLSX.write(wb, { bookType: 'xlsx', type: 'base64' });
      
      // Create filename
      const today = new Date().toISOString().split('T')[0];
      const filename = `payment_report_${today}.xlsx`;
      
      // Try multiple sharing methods
      let shareSuccess = false;
      
      // Method 1: Try direct file sharing
      try {
        // Create a temporary file path
        const tempPath = `${FileSystem.cacheDirectory || 'file:///tmp/'}${filename}`;
        
        // Write the file
        await FileSystem.writeAsStringAsync(tempPath, excelBuffer, {
          encoding: 'base64',
        });
        
        // Try to share the file
        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(tempPath, {
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            dialogTitle: 'Download Excel File',
          });
          shareSuccess = true;
        }
      } catch {
        // Silent fail - try next method
      }
      
      // Method 2: Try data URI sharing
      if (!shareSuccess) {
        try {
          const dataUri = `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${excelBuffer}`;
          
          if (await Sharing.isAvailableAsync()) {
            await Sharing.shareAsync(dataUri, {
              mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              dialogTitle: 'Download Excel File',
            });
            shareSuccess = true;
          }
        } catch {
          // Silent fail
        }
      }
      
      // If sharing succeeded, show success message
      if (shareSuccess) {
        Alert.alert(
          '✅ Excel File Downloaded!',
          `Excel file "${filename}" has been downloaded successfully!\n\n📈 Report Summary:\n• ${reportSummary.totalPayments} payments\n• Rs.${reportSummary.totalAmount.toFixed(2)} total\n• ${reportSummary.cashPayments} cash payments\n• ${reportSummary.phonePayments} phone payments\n\n📑 File contains:\n• Payments sheet (${reportSummary.totalPayments} records)\n• Summary sheet (key metrics)\n• Charts Data sheet (for visualizations)\n\n💡 Check your Downloads folder or Files app!`,
          [{ text: 'OK', style: 'default' }]
        );
      } else {
        // All sharing methods failed, show detailed instructions
        Alert.alert(
          'Excel Data Ready - Manual Creation Required',
          `Direct download failed, but all Excel data is ready!\n\n📈 Report Summary:\n• ${reportSummary.totalPayments} payments\n• Rs.${reportSummary.totalAmount.toFixed(2)} total\n• ${reportSummary.cashPayments} cash payments\n• ${reportSummary.phonePayments} phone payments\n\n💡 Manual Excel Creation Steps:\n\n1. Take a screenshot of this message\n2. Open Microsoft Excel on your computer\n3. Create new blank workbook\n4. Type the following data:\n\nDate,Amount,Type,Mode,Customer ID\n${reportData.map(p => 
            `${new Date(p.paymentDate).toLocaleDateString()},${p.amountPaid},${p.paymentType},${p.paymentMode},${p.customerId || ''}`
          ).join('\n')}\n\n5. Save as ${filename}\n\n📱 Alternative: Email this report data to yourself and open on computer.`,
          [{ text: 'OK', style: 'default' }]
        );
      }
      
    } catch {
      // Error handled below
      
      Alert.alert(
        '❌ Export Failed',
        'Unable to export Excel file. Please try again or contact support.\n\n💡 Tip: Make sure you have enough storage space and try again.',
        [{ text: 'OK', style: 'default' }]
      );
    }
  };

  // Helper function to convert ArrayBuffer to Base64
  function arrayBufferToBase64(buffer: ArrayBuffer) {
    let binary = '';
    const bytes = new Uint8Array(buffer);
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  // Type definitions for data structures
interface Village {
  id: string;
  name?: string;
  dayOfWeek?: string;
  [key: string]: any; // Allow additional properties
}

interface Customer {
  id: string;
  name?: string;
  village?: string;
  phone?: string;
  aadhar?: string;
  co?: string;
  villageId?: string;
  numericalId?: number;
  [key: string]: any; // Allow additional properties
}

interface Loan {
  id: string;
  customerId: string;
  startDate: number;
  totalPayable?: number;
  principalAmount?: number;
  status?: string;
}

interface Payment {
  id?: string;
  customerId?: string;
  paymentDate: number;
  amountPaid?: number;
  amount?: number;
  paymentType?: string;
  type?: string;
  previousBalance?: number;
  newLoan?: number;
  loanId?: string;
  [key: string]: any; // Allow additional properties
}

  const orangeColor = { rgb: "C55A11" };
  const blackColor = { rgb: "000000" };
  const redColor = { rgb: "FF0000" };
  const purpleColor = { rgb: "7030A0" };
  const whiteColor = { rgb: "FFFFFF" };

  const [isExporting, setIsExporting] = useState(false);

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const exportLoanTracker = async () => {
    try {
      setIsExporting(true);
      // Lazy load XLSX library
      const XLSX = await loadXLSX();
      // Create weekly loan tracker Excel workbook
      const wb = XLSX.utils.book_new();
      
      // Generate dates from March 15, 2026 to May 17, 2026 in 7-day increments
      const startDate = new Date('2026-03-15');
      const endDate = new Date('2026-05-17');
      const dates = [];
      
      for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 7)) {
        dates.push(new Date(d));
      }
      
      // Create loan tracker data
      const loanData: any[] = [];
      
      // Row 1: Header with "Sunday"
      loanData.push({
        'A': 'Sunday',
        'B': '',
        'C': '',
        'D': '',
        'E': ''
      });
      
      // Row 2: Column headers
      loanData.push({
        'A': 'ID',
        'B': 'C/O',
        'C': 'Name',
        'D': 'Village, Phone Number and Aadhar',
        'E': '',
        'F': '',
        'G': '',
        'H': '',
        'I': '',
        'J': '',
        'K': '',
        'L': '',
        'M': '',
        'N': '',
        'O': '',
        'P': '',
        'Q': '',
        'R': '',
        'S': '',
        'T': '',
        'U': '',
        'V': '',
        'W': '',
        'X': '',
        'Y': '',
        'Z': ''
      });
      
      // Sample data rows (3 customers)
      const sampleCustomers = [
        {
          id: 'L001',
          name: 'Rajesh Kumar',
          village: 'Village Rampur, Phone: 9876543210, Aadhar: 1234-5678-9012',
          weeklyData: [
            { date: '15-03-2026', type: 'disbursement', amount: 5000, balance: 5000 },
            { date: '22-03-2026', type: 'payment', amount: 1000, balance: 4000 },
            { date: '29-03-2026', type: 'missed', amount: 0, balance: 4000 },
            { date: '05-04-2026', type: 'renewal', amount: 2000, balance: 2000 }
          ]
        },
        {
          id: 'L002',
          name: 'Sita Devi',
          village: 'Village Bhopur, Phone: 9876543211, Aadhar: 2345-6789-0123',
          weeklyData: [
            { date: '15-03-2026', type: 'disbursement', amount: 3000, balance: 3000 },
            { date: '22-03-2026', type: 'payment', amount: 500, balance: 2500 },
            { date: '29-03-2026', type: 'missed', amount: 0, balance: 2500 },
            { date: '05-04-2026', type: 'renewal', amount: 1500, balance: 1500 }
          ]
        },
        {
          id: 'L003',
          name: 'Ram Singh',
          village: 'Village Delhi, Phone: 9876543212, Aadhar: 3456-7890-1234',
          weeklyData: [
            { date: '15-03-2026', type: 'disbursement', amount: 8000, balance: 8000 },
            { date: '22-03-2026', type: 'payment', amount: 2000, balance: 6000 },
            { date: '29-03-2026', type: 'missed', amount: 0, balance: 6000 },
            { date: '05-04-2026', type: 'renewal', amount: 3000, balance: 3000 }
          ]
        }
      ];
      
      // Add data for each week
      dates.forEach((weekDate, weekIndex) => {
        // Format date as DD-MM-YYYY
        const formattedDate = `${weekDate.getDate().toString().padStart(2, '0')}-${(weekDate.getMonth() + 1).toString().padStart(2, '0')}-${weekDate.getFullYear()}`;
        
        // Add date column
        loanData.push({
          'A': formattedDate,
          'B': '',
          'C': '',
          'D': '',
          'E': '',
          'F': '',
          'G': '',
          'H': '',
          'I': '',
          'J': '',
          'K': '',
          'L': '',
          'M': '',
          'N': '',
          'O': '',
          'P': '',
          'Q': '',
          'R': '',
          'S': '',
          'T': '',
          'U': '',
          'V': '',
          'W': '',
          'X': '',
          'Y': '',
          'Z': ''
        });
        
        // Add customer data for this week
        sampleCustomers.forEach((customer, customerIndex) => {
          const weekData = customer.weeklyData.find((w: any) => w.date === formattedDate);
          
          if (weekData) {
            loanData.push({
              'A': customer.id,
              'B': weekData.type === 'disbursement' ? 'Disbursement' : weekData.type === 'payment' ? 'Payment' : weekData.type === 'renewal' ? 'Renewal' : '',
              'C': customer.name,
              'D': customer.village,
              'E': weekData.type === 'renewal' ? 
                `Previous Balance: ${weekData.balance - weekData.amount}\nNew Loan: ${weekData.amount}` : 
                weekData.amount.toString()
            });
          }
        });
      });
      
      // Create worksheet with loan tracker data
      const wsLoanTracker = XLSX.utils.json_to_sheet(loanData);
      
      // Set column widths
      const colWidths = [
        { wch: 10 },  // A - Date
        { wch: 15 },  // B - C/O
        { wch: 25 },  // C - Name
        { wch: 40 },  // D - Village/Phone/Aadhar
        { wch: 15 }   // E - and more columns for additional weeks
      ];
      
      // Add more column widths for all weeks
      for (let i = 4; i <= 26; i++) {
        colWidths.push({ wch: 12 });
      }
      
      wsLoanTracker['!cols'] = colWidths;
      
      // Apply cell styling
      for (let rowNum = 0; rowNum < loanData.length; rowNum++) {
        for (let colNum = 0; colNum < Object.keys(loanData[rowNum]).length - 1; colNum++) {
          const cellRef = XLSX.utils.encode_cell({ r: rowNum, c: colNum });
          const cell = wsLoanTracker[cellRef];
          
          if (!cell) continue;
          
          // Apply styling based on content
          const cellValue = cell.v || '';
          
          if (cellValue.includes('Disbursement') || cellValue.includes('5000') || cellValue.includes('3000') || cellValue.includes('8000')) {
            // Orange text for loan amounts
            cell.s = {
              font: { color: { rgb: "C55A11" } }
            };
          } else if (cellValue.includes('Payment') || cellValue.includes('1000') || cellValue.includes('2000')) {
            // Black text for regular payments
            cell.s = {
              font: { color: { rgb: "000000" } }
            };
          } else if (cellValue.includes('Missed') || cellValue.includes('Due')) {
            // Red fill with white text for missed payments
            cell.s = {
              fill: { fgColor: { rgb: "FF0000" } },
              font: { color: { rgb: "FFFFFF" } }
            };
          } else if (cellValue.includes('Renewal')) {
            // Check if it's a renewal cell with multiple values
            if (cellValue.includes('Previous Balance')) {
              // Purple text for remaining balance
              cell.s = {
                font: { color: { rgb: "7030A0" } }
              };
            } else if (cellValue.includes('New Loan')) {
              // Orange text for new renewal amount
              cell.s = {
                font: { color: { rgb: "C55A11" } }
              };
            }
          } else if (cellValue === 'Sunday') {
            // Header styling
            cell.s = {
              font: { bold: true, color: { rgb: "000000" } },
              fill: { fgColor: { rgb: "F0F0F0" } }
            };
          } else if (['ID', 'C/O', 'Name'].includes(cellValue)) {
            // Column header styling
            cell.s = {
              font: { bold: true, color: { rgb: "000000" } },
              fill: { fgColor: { rgb: "E0E0E0" } }
            };
          }
          
          wsLoanTracker[cellRef] = cell;
        }
      }
      
      XLSX.utils.book_append_sheet(wb, wsLoanTracker, 'Loan Tracker');
      
      // Generate Excel file as base64
      const excelBuffer = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
      const excelBase64 = arrayBufferToBase64(excelBuffer);
      
      // Create filename
      const today = new Date().toISOString().split('T')[0];
      const filename = `Loan_Collection_Tracker_${today}.xlsx`;
      
      // Try multiple sharing methods
      let shareSuccess = false;
      
      // Method 1: Try direct file sharing
      try {
        // Create a temporary file path
        const tempPath = `${FileSystem.cacheDirectory || 'file:///tmp/'}${filename}`;
        
        // Write the file
        await FileSystem.writeAsStringAsync(tempPath, excelBase64, {
          encoding: 'base64',
        });
        
        // Try to share the file
        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(tempPath, {
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            dialogTitle: 'Download Excel File',
          });
          shareSuccess = true;
        }
      } catch {
        // Silent fail - try next method
      }
      
      // Method 2: Try data URI sharing
      if (!shareSuccess) {
        try {
          const dataUri = `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${excelBase64}`;
          
          if (await Sharing.isAvailableAsync()) {
            await Sharing.shareAsync(dataUri, {
              mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              dialogTitle: 'Download Excel File',
            });
            shareSuccess = true;
          }
        } catch {
          // Silent fail
        }
      }
      
      // If sharing succeeded, show success message
      if (shareSuccess) {
        Alert.alert(
          '✅ Excel File Downloaded!',
          `Excel file "${filename}" has been downloaded successfully!\n\n📈 Report Summary:\n• ${reportSummary.totalPayments} payments\n• Rs.${reportSummary.totalAmount.toFixed(2)} total\n• ${reportSummary.cashPayments} cash payments\n• ${reportSummary.phonePayments} phone payments\n\n📑 File contains:\n• Payments sheet (${reportSummary.totalPayments} records)\n• Summary sheet (key metrics)\n• Charts Data sheet (for visualizations)\n\n💡 Check your Downloads folder or Files app!`,
          [{ text: 'OK', style: 'default' }]
        );
      } else {
        // All sharing methods failed, show detailed instructions
        Alert.alert(
          'Excel Data Ready - Manual Creation Required',
          `Direct download failed, but all Excel data is ready!\n\n📈 Report Summary:\n• ${reportSummary.totalPayments} payments\n• Rs.${reportSummary.totalAmount.toFixed(2)} total\n• ${reportSummary.cashPayments} cash payments\n• ${reportSummary.phonePayments} phone payments\n\n💡 Manual Excel Creation Steps:\n\n1. Take a screenshot of this message\n2. Open Microsoft Excel on your computer\n3. Create new blank workbook\n4. Type the following data:\n\nDate,Amount,Type,Mode,Customer ID\n${reportData.map(p => 
            `${new Date(p.paymentDate).toLocaleDateString()},${p.amountPaid},${p.paymentType},${p.paymentMode},${p.customerId || ''}`
          ).join('\n')}\n\n5. Save as ${filename}\n\n📱 Alternative: Email this report data to yourself and open on computer.`,
          [{ text: 'OK', style: 'default' }]
        );
      }
      
    } catch {
      // Error handled below
      
      Alert.alert(
        '❌ Export Failed',
        'Unable to export Excel file. Please try again or contact support.\n\n💡 Tip: Make sure you have enough storage space and try again.',
        [{ text: 'OK', style: 'default' }]
      );
    } finally {
      setIsExporting(false);
    }
  };

  // Helper functions
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const getPaymentCellValue = (payment: any) => {
    switch (payment.type) {
      case 'disbursement':
        return payment.amount.toString();
      case 'payment':
        return payment.amount.toString();
      case 'due':
        return 'Due';
      case 'renewal':
        return `${payment.previousBalance}\n${payment.amount}`;
      default:
        return payment.amount.toString();
    }
  };
  
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const getPaymentCellStyle = (payment: any) => {
    switch (payment.type) {
      case 'disbursement':
        return {
          font: { color: orangeColor },
          alignment: { horizontal: "center", vertical: "center" }
        };
      case 'payment':
        return {
          font: { color: blackColor },
          alignment: { horizontal: "center", vertical: "center" }
        };
      case 'due':
        return {
          font: { color: whiteColor },
          fill: { fgColor: redColor },
          alignment: { horizontal: "center", vertical: "center" }
        };
      case 'renewal':
        return {
          font: { color: purpleColor },
          alignment: { horizontal: "center", vertical: "center" }
        };
      default:
        return {
          font: { color: blackColor },
          alignment: { horizontal: "center", vertical: "center" }
        };
    }
  };

  // Generate Day Report
  // Generate Totals Report
  const generateTotalsReport = async () => {
    if (!user) {
      Alert.alert("Error", "Please login first");
      return;
    }
    
    const from = parseDateInput(totalsFromDate);
    const rawTo = parseDateInput(totalsToDate);
    
    if (!from || !rawTo) {
      Alert.alert("Error", "Please select valid dates");
      return;
    }
    
    const to = new Date(rawTo).setHours(23, 59, 59, 999);
    
    if (from > to) {
      Alert.alert("Error", "From date cannot be after to date");
      return;
    }

    setTotalsLoading(true);
    
    try {
      // Fetch all data
      const [villagesSnap, customersSnap, loansSnap, paymentsSnap] = await Promise.all([
        getDocs(query(collection(db, "villages"), where("userId", "==", user.uid))),
        getDocs(query(collection(db, "customers"), where("userId", "==", user.uid))),
        getDocs(query(collection(db, "loans"), where("userId", "==", user.uid))),
        getDocs(query(collection(db, "payments"), where("userId", "==", user.uid))),
      ]);
      
      const villages = villagesSnap.docs.map(doc => ({ id: doc.id, ...doc.data() })) as Village[];
      const customers = customersSnap.docs.map(doc => ({ id: doc.id, ...doc.data() })) as Customer[];
      const activeCustomers = customers.filter((customer) => customer.isActive !== false);
      const activeCustomerIds = new Set(activeCustomers.map((customer) => customer.id));
      const loans = loansSnap.docs.map(doc => ({ id: doc.id, ...doc.data() })) as Loan[];
      const activeLoans = loans.filter((loan) => activeCustomerIds.has(loan.customerId));
      const loanCustomerById = new Map(activeLoans.map((loan) => [loan.id, loan.customerId]));
      const payments = paymentsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() })) as Payment[];
      
      // Prepare results array
      const results: any[] = [];
      const dayNames = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
      const shifts = ["Morning", "Evening"];
      
      let totalCollected = 0;
      let totalDistributed = 0;
      
      // Calculate for each day and shift
      for (const dayName of dayNames) {
        for (const shiftName of shifts) {
          const shiftPayments = payments.filter((payment) => {
            const paymentDate = toMillis(payment.paymentDate);
            if (paymentDate < from || paymentDate > to) return false;
            if (!isCashCollectionPayment(payment)) return false;

            const customerId = payment.customerId ?? loanCustomerById.get(payment.loanId);
            if (!customerId) return false;
            const customer = customers.find(c => c.id === customerId);
            if (!customer) return false;
            const village = villages.find(v => v.id === customer.villageId);
            if (!village) return false;

            const schedule = getVillageScheduleAtTime(village, paymentDate);
            return schedule && schedule.dayOfWeek === dayName && schedule.shift === shiftName;
          });

          const shiftRolloverOffset = payments
            .filter((payment) => {
              if (payment.paymentType !== "RENEWAL_CLOSURE" && (payment as any).type !== "RENEWAL_CLOSURE") return false;
              const paymentDate = toMillis(payment.paymentDate);
              if (paymentDate < from || paymentDate > to) return false;
              const customerId = payment.customerId ?? loanCustomerById.get(payment.loanId);
              const customer = customers.find((c) => c.id === customerId);
              const village = customer ? villages.find((v) => v.id === customer.villageId) : undefined;
              if (!village) return false;
              const schedule = getVillageScheduleAtTime(village, paymentDate);
              return schedule && schedule.dayOfWeek === dayName && schedule.shift === shiftName;
            })
            .reduce((sum, payment) => sum + Number(payment.amountPaid ?? 0), 0);

          const shiftLoans = loans.filter((loan) => {
            const loanDate = toMillis(loan.startDate);
            if (loanDate < from || loanDate > to) return false;

            const customerId = loan.customerId;
            const customer = customers.find(c => c.id === customerId);
            if (!customer) return false;
            const village = villages.find(v => v.id === customer.villageId);
            if (!village) return false;

            const schedule = getVillageScheduleAtTime(village, loanDate);
            return schedule && schedule.dayOfWeek === dayName && schedule.shift === shiftName;
          });

          // Calculate collected amount (excluding DUE payments)
          const cashReceived = shiftPayments.reduce((sum, p) => sum + Number(p.amountPaid ?? 0), 0);
          
          // Calculate distributed amount (loans disbursed in date range)
          const renewalMovement = getRenewalCashMovement(
            shiftLoans.reduce((sum, l) => sum + getLoanDistributedAmount(l as any), 0),
            shiftRolloverOffset
          );
          const collected = cashReceived + renewalMovement.collected;
          const distributed = renewalMovement.distributed;
          
          totalCollected += collected;
          totalDistributed += distributed;
          
          results.push({
            day: dayName,
            shift: shiftName,
            collected,
            distributed
          });
        }
      }
      
      // Add totals at the end
      results.push({
        day: "Total",
        shift: "",
        collected: totalCollected,
        distributed: totalDistributed
      });
      
      setTotalsData(results);
      setShowTotalsModal(true);
    } catch (error) {
      console.error("Error generating totals report:", error);
      Alert.alert("Error", "Failed to generate totals report");
    } finally {
      setTotalsLoading(false);
    }
  };

  const generateDayReport = async () => {
    if (!user) {
      Alert.alert("Error", "Please login first");
      return;
    }
    
    const selectedDate = parseDateInput(dayReportDate);
    if (!selectedDate) {
      Alert.alert("Error", "Please select a valid date");
      return;
    }

    setDayReportLoading(true);
    
    try {
      // Get start and end of selected day
      const startOfDay = new Date(selectedDate);
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date(selectedDate);
      endOfDay.setHours(23, 59, 59, 999);
      const startMs = startOfDay.getTime();
      const endMs = endOfDay.getTime();

      // Fetch payments for the day
      const paymentsQuery = query(
        collection(db, "payments"),
        where("userId", "==", user.uid)
      );
      const [paymentsSnap, loansSnap, customersSnap, villagesSnap] = await Promise.all([
        getDocs(paymentsQuery),
        getDocs(query(collection(db, "loans"), where("userId", "==", user.uid))),
        getDocs(query(collection(db, "customers"), where("userId", "==", user.uid))),
        getDocs(query(collection(db, "villages"), where("userId", "==", user.uid))),
      ]);
      const selectedDayName = startOfDay.toLocaleDateString("en-US", { weekday: "long" });
      const villages = villagesSnap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as object) })) as Village[];
      const customers = customersSnap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as object) })) as Customer[];
      const loans = loansSnap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as object) })) as Loan[];
      const payments = paymentsSnap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as object) })) as Payment[];
      
      const activeCustomers = customers.filter((c) => c.isActive !== false);
      const activeCustomerIds = new Set(activeCustomers.map((c) => c.id));
      const activeLoans = loans.filter((l) => activeCustomerIds.has(l.customerId));
      const loanCustomerById = new Map(activeLoans.map((l) => [l.id, l.customerId]));

      const dayPayments = payments.filter((p) => {
        const paymentDate = toMillis(p.paymentDate);
        if (paymentDate < startMs || paymentDate > endMs) return false;
        if (!isCashCollectionPayment(p)) return false;

        const customerId = p.customerId ?? loanCustomerById.get(p.loanId);
        if (!customerId) return false;
        const customer = customers.find((c) => c.id === customerId);
        if (!customer) return false;
        const village = villages.find((v) => v.id === customer.villageId);
        if (!village) return false;

        const schedule = getVillageScheduleAtTime(village, startMs);
        return schedule && schedule.dayOfWeek === selectedDayName && schedule.shift === dayReportShift;
      });

      // Calculate collections by mode
      let cashCollection = 0;
      let phoneCollection = 0;
      
      dayPayments.forEach((p) => {
        if (p.paymentMode === "CASH") {
          cashCollection += p.amountPaid || 0;
        } else if (p.paymentMode === "PHONE") {
          phoneCollection += p.amountPaid || 0;
        }
      });

      const dayLoans = activeLoans.filter((loan) => {
        const loanDate = toMillis(loan.startDate);
        if (loanDate < startMs || loanDate > endMs) return false;

        const customerId = loan.customerId;
        const customer = customers.find((c) => c.id === customerId);
        if (!customer) return false;
        const village = villages.find((v) => v.id === customer.villageId);
        if (!village) return false;

        const schedule = getVillageScheduleAtTime(village, startMs);
        return schedule && schedule.dayOfWeek === selectedDayName && schedule.shift === dayReportShift;
      });

      const dayRolloverPayments = payments
        .filter((payment) => {
          if (payment.paymentType !== "RENEWAL_CLOSURE" && (payment as any).type !== "RENEWAL_CLOSURE") return false;
          const paymentDate = toMillis(payment.paymentDate);
          if (paymentDate < startMs || paymentDate > endMs) return false;
          const customerId = payment.customerId ?? loanCustomerById.get(payment.loanId);
          const customer = customers.find((c) => c.id === customerId);
          const village = customer ? villages.find((v) => v.id === customer.villageId) : undefined;
          if (!village) return false;
          const schedule = getVillageScheduleAtTime(village, startMs);
          return schedule && schedule.dayOfWeek === selectedDayName && schedule.shift === dayReportShift;
        });
      const dayRolloverCash = dayRolloverPayments
        .filter((payment) => payment.paymentMode === "CASH")
        .reduce((sum, payment) => sum + Number(payment.amountPaid ?? 0), 0);
      const dayRolloverPhone = dayRolloverPayments
        .filter((payment) => payment.paymentMode === "PHONE")
        .reduce((sum, payment) => sum + Number(payment.amountPaid ?? 0), 0);
      const cashMovement = getRenewalCashMovement(
        dayLoans.filter((loan) => (((loan as any).disbursementMode ?? (loan as any).disbursement_mode) !== "PHONE"))
          .reduce((sum, loan) => sum + getLoanDistributedAmount(loan as any), 0),
        dayRolloverCash
      );
      const phoneMovement = getRenewalCashMovement(
        dayLoans.filter((loan) => (((loan as any).disbursementMode ?? (loan as any).disbursement_mode) === "PHONE"))
          .reduce((sum, loan) => sum + getLoanDistributedAmount(loan as any), 0),
        dayRolloverPhone
      );
      cashCollection += cashMovement.collected;
      phoneCollection += phoneMovement.collected;
      const totalDistributed = cashMovement.distributed + phoneMovement.distributed;

      const newData = {
        cashCollection,
        phoneCollection,
        totalCollection: cashCollection + phoneCollection,
        totalDistributed,
        paymentCount: dayPayments.length,
      };

      setDayReportData(newData);
      setShowDayReportResult(true);
      
    } catch {
      // Error will be shown in alert
      Alert.alert("Error", "Failed to generate day report. Please try again.");
    } finally {
      setDayReportLoading(false);
    }
  };

  const exportWeeklyCollectionReport = async () => {
    if (!user || isExporting) return;

    try {
      setIsExporting(true);
      // Lazy load XLSX library
      const XLSX = await loadXLSX();
      
      const fromTs = parseDateInput(fromDate);
      const toTs = parseDateInput(toDate);
      if (!fromTs || !toTs || fromTs > toTs) {
        Alert.alert('Invalid Date Range', 'Please select a valid From and To date.');
        return;
      }

      const money = (value: any): number => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
      };

      const getStartOfDay = (ts: number): number => {
        const d = new Date(ts);
        d.setHours(0, 0, 0, 0);
        return d.getTime();
      };

      const getEndOfDay = (ts: number): number => {
        const d = new Date(ts);
        d.setHours(23, 59, 59, 999);
        return d.getTime();
      };

      const getCollectionWeekStart = (startDate: number, dayName: string): number => {
        const dayMap: Record<string, number> = {
          Sunday: 0,
          Monday: 1,
          Tuesday: 2,
          Wednesday: 3,
          Thursday: 4,
          Friday: 5,
          Saturday: 6,
        };
        const targetDay = dayMap[dayName];
        const d = new Date(startDate);
        while (targetDay !== undefined && d.getDay() !== targetDay) {
          d.setDate(d.getDate() - 1);
        }
        return getStartOfDay(d.getTime());
      };

      const formatSheetDate = (ts: number): string => {
        const d = new Date(ts);
        const day = `${d.getDate()}`.padStart(2, '0');
        const month = `${d.getMonth() + 1}`.padStart(2, '0');
        return `${day}-${month}-${d.getFullYear()}`;
      };

      const fetchUserCollection = async <T,>(name: string): Promise<T[]> => {
        const snap = await getDocs(query(collection(db, name), where('userId', '==', user.uid)));
        return snap.docs.map((docSnap) => ({ id: docSnap.id, ...(docSnap.data() as object) })) as T[];
      };

      const villagesData = await fetchUserCollection<Village>('villages');
      const allCustomers = await fetchUserCollection<Customer>('customers');
      const loansData = (await fetchUserCollection<Loan>('loans')).map((loan) => ({
        ...loan,
        startDate: toMillis(loan.startDate),
        principalAmount: money(loan.principalAmount),
        totalPayable: money(loan.totalPayable),
      }));
      const paymentsData = (await fetchUserCollection<Payment>('payments')).map((payment) => ({
        ...payment,
        paymentDate: toMillis(payment.paymentDate),
        amountPaid: money(payment.amountPaid),
      }));

      const reportStart = getStartOfDay(fromTs);
      const reportEnd = getEndOfDay(toTs);

      const customersData = allCustomers;

      if (customersData.length === 0 || villagesData.length === 0) {
        Alert.alert('No Data Found', 'No customers or villages found for this account.');
        return;
      }

      const ORANGE = 'C55A11';
      const RED = 'FF0000';
      const WHITE = 'FFFFFF';
      const BLACK = '000000';
      const GRAY = 'C0C0C0';

      const baseAlignment = { horizontal: 'center', vertical: 'center', wrapText: true };
      const standardStyle = { alignment: baseAlignment };

      const headerStyle = {
        font: { bold: true, color: { rgb: BLACK } },
        fill: { patternType: 'solid', fgColor: { rgb: GRAY } },
        alignment: baseAlignment,
        border: {
          top: { style: 'thin', color: { rgb: BLACK } },
          bottom: { style: 'thin', color: { rgb: BLACK } },
          left: { style: 'thin', color: { rgb: BLACK } },
          right: { style: 'thin', color: { rgb: BLACK } },
        },
      };
      const dueStyle = {
        font: { bold: true, color: { rgb: WHITE } },
        fill: { patternType: 'solid', fgColor: { rgb: RED } },
        alignment: baseAlignment,
      };
      const movedStyle = {
        font: { bold: true, color: { rgb: 'FF8C00' } }, // Orange: #FF8C00
        alignment: baseAlignment,
      };
      const closedStyle = {
        font: { bold: true, color: { rgb: '7F7F7F' } }, // Gray text for Closed
        alignment: baseAlignment,
      };
      const orangeStyle = {
        font: { bold: true, color: { rgb: ORANGE } },
        alignment: baseAlignment,
      };
      const redTextStyle = {
        font: { bold: true, color: { rgb: RED } },
        alignment: baseAlignment,
      };

      const wb = XLSX.utils.book_new();
      const orderedDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      const orderedShifts = ['Morning', 'Evening'];
      const makeSheetName = (dayName: string, shiftName: string) =>
        `${dayName} ${shiftName}`.replace(/[\\/?*[\]:]/g, '').slice(0, 31);

      for (const dayName of orderedDays) {
        for (const shiftName of orderedShifts) {
          const shiftVillages = villagesData.filter((v) => {
            const schedule = getVillageScheduleAtTime(v, reportEnd);
            return schedule && schedule.dayOfWeek === dayName && schedule.shift === shiftName;
          });
          const shiftCustomers = customersData.filter((customer) => {
            const history = (customer as any).villageHistory || [];
            if (history.length > 0) {
              return history.some((h: any) => h.villageId && shiftVillages.some((v) => v.id === h.villageId));
            }
            return shiftVillages.some((village) => village.id === customer.villageId) ||
                   (customer.movedFromVillage && shiftVillages.some((village) => village.id === customer.movedFromVillage));
          });
          if (shiftCustomers.length === 0) continue;

          const mondayWeeks: number[] = [];
          let currMonday = getCollectionWeekStart(reportStart, 'Monday');
          while (currMonday <= reportEnd) {
            mondayWeeks.push(currMonday);
            const next = new Date(currMonday);
            next.setDate(next.getDate() + 7);
            currMonday = next.getTime();
          }

          const refVillage = shiftVillages[0];
          let weekDates: number[] = [];
          if (refVillage) {
            const allRefDates = getCollectionDatesForVillage(refVillage, reportEnd);
            weekDates = mondayWeeks.map((mondayStr) => {
              const startW = getStartOfDay(mondayStr);
              const endW = getEndOfDay(mondayStr + 6 * 24 * 60 * 60 * 1000 + 23 * 60 * 60 * 1000 + 59 * 60 * 1000);
              const dateInWeek = allRefDates.find((d) => d >= startW && d <= endW);
              if (dateInWeek !== undefined) {
                return dateInWeek;
              }
              // Fallback if that week was skipped: use the schedule active in that week
              const schedule = getVillageScheduleAtTime(refVillage, mondayStr);
              const dayMap: Record<string, number> = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };
              const targetDay = dayMap[schedule?.dayOfWeek || dayName];
              const offset = targetDay === 0 ? 6 : targetDay - 1;
              return mondayStr + offset * 24 * 60 * 60 * 1000;
            });
          } else {
            const dayMap: Record<string, number> = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };
            const targetDay = dayMap[dayName];
            const offset = targetDay === 0 ? 6 : targetDay - 1;
            weekDates = mondayWeeks.map((mondayStr) => mondayStr + offset * 24 * 60 * 60 * 1000);
          }

          if (weekDates.length === 0) continue;

          const weeklyDisbursed = new Array(weekDates.length).fill(0);
          const weeklyCollected = new Array(weekDates.length).fill(0);
          const sheetTitle = `${dayName} ${shiftName}`;
          const sheetData: any[][] = [
            [sheetTitle],
            ['ID', 'C/O', 'Name', 'Village, Phone Number and Aadhar', ...weekDates.map(formatSheetDate)],
          ];
          const cellStyles = new Map<string, any>();
          const setStyle = (rowIndex: number, colIndex: number, style: any) => {
            cellStyles.set(XLSX.utils.encode_cell({ r: rowIndex, c: colIndex }), style);
          };

          setStyle(0, 0, { font: { bold: true, color: { rgb: BLACK }, sz: 12 }, alignment: baseAlignment });
          for (let col = 0; col < 4 + weekDates.length; col += 1) {
            setStyle(1, col, headerStyle);
          }

          // Group customers by village, then sort by numericalId within each village
          const sortedVillages = [...shiftVillages].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
          
          sortedVillages.forEach((village) => {
            const villageCustomers = shiftCustomers
              .filter((c) => {
                const history = (c as any).villageHistory || [];
                if (history.length > 0) {
                  return history.some((h: any) => h.villageId === village.id);
                }
                return c.villageId === village.id || c.movedFromVillage === village.id;
              });

            const getSortId = (customer: any): number | null => {
              const history = customer.villageHistory || [];
              const segment = history.find((item: any) => item.villageId === village.id);
              const rawId = history.length > 0
                ? segment?.numericalId
                : customer.villageId === village.id
                  ? customer.numericalId
                  : customer.movedFromNumericalId;
              const numericalId = Number(rawId);
              return Number.isSafeInteger(numericalId) && numericalId > 0 ? numericalId : null;
            };
            const currentCustomerIds = selectCurrentCustomerIds(villageCustomers.map((customer) => ({
              customerId: customer.id,
              villageId: village.id,
              numericalId: getSortId(customer),
              isCurrent: customer.villageId === village.id,
              isActive: customer.isActive !== false,
              createdAt: toMillis(customer.createdAt),
            })));
            const exportVillageCustomers = villageCustomers
              .filter((customer) => currentCustomerIds.has(customer.id))
              .sort((a, b) => {
                const aId = getSortId(a) ?? Number.MAX_SAFE_INTEGER;
                const bId = getSortId(b) ?? Number.MAX_SAFE_INTEGER;
                return aId - bId || a.id.localeCompare(b.id);
              });

            if (exportVillageCustomers.length === 0) return;
            
            const villageCollectionDates = getCollectionDatesForVillage(village, reportEnd);
            
            // Add village header row
            const villageHeaderRow = sheetData.length;
            sheetData.push([`Village: ${village.name}`]);
            setStyle(villageHeaderRow, 0, { 
              font: { bold: true, color: { rgb: WHITE }, sz: 11 }, 
              fill: { patternType: 'solid', fgColor: { rgb: '1565C0' } },
              alignment: baseAlignment 
            });
            // Merge village header across all columns
            for (let col = 1; col < 4 + weekDates.length; col++) {
              setStyle(villageHeaderRow, col, { 
                fill: { patternType: 'solid', fgColor: { rgb: '1565C0' } },
                alignment: baseAlignment 
              });
            }

            exportVillageCustomers.forEach((customer) => {
            const history = ((customer as any).villageHistory || []) as any[];
            const legacyMovedWeek = typeof customer.movedOnWeek === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(customer.movedOnWeek)
              ? getISOWeekString(new Date(customer.movedOnWeek).getTime())
              : customer.movedOnWeek || null;
            const villageSegments = history.length > 0
              ? history.filter((seg: any) => seg.villageId === village.id)
              : [{
                  villageId: village.id,
                  villageName: village.name,
                  fromWeek: getISOWeekString(customer.createdAt || reportStart),
                  toWeek: customer.villageId === village.id ? null : legacyMovedWeek,
                  numericalId: customer.villageId === village.id ? customer.numericalId : customer.movedFromNumericalId,
                }];
            const customerLoans = loansData.filter((loan) => loan.customerId === customer.id);
            const customerPayments = paymentsData.filter((payment) =>
              customerLoans.some((loan) => loan.id === payment.loanId) || payment.customerId === customer.id
            );

            villageSegments.forEach((segment) => {
            const rowIndex = sheetData.length;
            const row: any[] = [
              segment.numericalId ?? '',
              customer.coId?.toString() ?? customer.coName ?? '',
              customer.name ?? '',
              `${village.name}\n${customer.phone ?? ''}${customer.alternativePhone ? `\nAlt: ${customer.alternativePhone}` : ''}\n${customer.aadhar ?? ''}`,
            ];
            for (let col = 0; col < 4; col += 1) setStyle(rowIndex, col, standardStyle);

            weekDates.forEach((weekDate, weekIdx) => {
              const startOfWeek = getStartOfDay(mondayWeeks[weekIdx]);
              const endOfWeek = getEndOfDay(mondayWeeks[weekIdx] + 6 * 24 * 60 * 60 * 1000 + 23 * 60 * 60 * 1000 + 59 * 60 * 1000);
              const colIndex = 4 + weekIdx;
              const colWeekStr = getISOWeekString(weekDate);
              const startsAfterThisWeek = colWeekStr < segment.fromWeek;
              const movedOutThisWeekOrEarlier = segment.toWeek !== null && colWeekStr >= segment.toWeek;

              if (startsAfterThisWeek) {
                row.push('');
                setStyle(rowIndex, colIndex, standardStyle);
                return;
              }

              if (movedOutThisWeekOrEarlier) {
                row.push('MOVED');
                setStyle(rowIndex, colIndex, movedStyle);
                return;
              }

              const closedWeekStr = customer.closedAt ? getISOWeekString(toMillis(customer.closedAt)) : '';
              const isClosedLaterWeek = customer.isActive === false && (
                !customer.closedAt || colWeekStr > closedWeekStr
              );

              if (isClosedLaterWeek) {
                row.push('Closed');
                setStyle(rowIndex, colIndex, closedStyle);
                return;
              }

              // Check if the village itself was scheduled on this day/shift during this week
              const isVillageOnThisSheetThisWeek = villageCollectionDates.some((d) => d >= startOfWeek && d <= endOfWeek);

              if (!isVillageOnThisSheetThisWeek) {
                // If it was on this sheet in a previous week, show "MOVED". Otherwise, show empty "".
                const wasOnThisSheetPreviously = Array.isArray(village.routeHistory) && village.routeHistory.some((seg: any) => 
                  seg.dayOfWeek === dayName && 
                  seg.shift === shiftName && 
                  toMillis(seg.fromDate) < weekDate
                );
                
                if (wasOnThisSheetPreviously) {
                  row.push('MOVED');
                  setStyle(rowIndex, colIndex, movedStyle);
                } else {
                  row.push('');
                  setStyle(rowIndex, colIndex, standardStyle);
                }
                return;
              }

              const history = (customer as any).villageHistory || [];
              if (false && history.length > 0) {
                const segments = history.filter((seg: any) => seg.villageId === village.id);
                if (segments.length > 0) {
                  const activeSeg = segments.find((seg: any) => colWeekStr >= seg.fromWeek && (seg.toWeek === null || colWeekStr <= seg.toWeek));
                  if (activeSeg) {
                    const segIndex = history.indexOf(activeSeg);
                    const isFirstWeekOfSegment = colWeekStr === activeSeg.fromWeek;
                    const hasPreviousSegment = segIndex > 0;
                    
                    if (isFirstWeekOfSegment && hasPreviousSegment) {
                      const totalPaidBefore = customerPayments
                        .filter((payment) => isRealCollectionPayment(payment) && payment.paymentDate < startOfWeek)
                        .reduce((sum, payment) => sum + money(payment.amountPaid), 0);
                      row.push(`Carried forward: ₹${totalPaidBefore}`);
                      setStyle(rowIndex, colIndex, standardStyle);
                      return; // skip to next week column
                    }
                  } else {
                    const allFromWeeks = segments.map((seg: any) => seg.fromWeek);
                    const earliestFromWeek = allFromWeeks.reduce((min, w) => w < min ? w : min, allFromWeeks[0]);
                    
                    if (colWeekStr < earliestFromWeek) {
                      row.push("");
                      setStyle(rowIndex, colIndex, standardStyle);
                      return; // skip to next week column
                    } else {
                      row.push("MOVED");
                      setStyle(rowIndex, colIndex, movedStyle);
                      return; // skip to next week column
                    }
                  }
                } else {
                  row.push("");
                  setStyle(rowIndex, colIndex, standardStyle);
                  return; // skip to next week column
                }
              } else {
                const moveWeekStart = null;

                if (moveWeekStart !== null) {
                  if (customer.villageId !== village.id) {
                    if (startOfWeek >= moveWeekStart) {
                      row.push("MOVED");
                      setStyle(rowIndex, colIndex, movedStyle);
                      return; // skip to next week column
                    }
                  } else {
                    if (startOfWeek < moveWeekStart) {
                      row.push("");
                      setStyle(rowIndex, colIndex, standardStyle);
                      return; // skip to next week column
                    }
                    if (startOfWeek === moveWeekStart) {
                      const totalPaidBefore = customerPayments
                        .filter((payment) => isRealCollectionPayment(payment) && payment.paymentDate < startOfWeek)
                        .reduce((sum, payment) => sum + money(payment.amountPaid), 0);
                      row.push(`Carried forward: ₹${totalPaidBefore}`);
                      setStyle(rowIndex, colIndex, standardStyle);
                      return; // skip to next week column
                    }
                  }
                }
              }

              const weekPayments = customerPayments.filter(
                (payment) => payment.paymentDate >= startOfWeek && payment.paymentDate <= endOfWeek
              );
              const loansStartingThisWeek = customerLoans.filter((loan) => {
                const loanStartDay = getStartOfDay(loan.startDate);
                return loanStartDay >= startOfWeek && loanStartDay <= endOfWeek;
              });
              const loanStartingThisWeek = loansStartingThisWeek[0];
              const segmentIndex = history.indexOf(segment);
              const isFirstWeekOfSegment = history.length > 0
                ? colWeekStr === segment.fromWeek
                : (!!customer.movedFromVillage && customer.villageId === village.id && colWeekStr === legacyMovedWeek);
              const isMovedVillageImport = history.length > 0
                ? segmentIndex > 0
                : (!!customer.movedFromVillage && customer.villageId === village.id);

              const carryForwardNote = isFirstWeekOfSegment && isMovedVillageImport
                ? (() => {
                    const totalPaidTillMoved = Math.trunc(
                      customerPayments
                        .filter((payment) => isRealCollectionPayment(payment) && payment.paymentDate < startOfWeek)
                        .reduce((sum, payment) => sum + money(payment.amountPaid), 0)
                    );
                    const totalGivenPrincipal = Math.trunc(
                      customerLoans.reduce((sum, l) => sum + getLoanPrincipalAmount(l as any), 0)
                    );
                    return `Paid till moved: \u20B9${totalPaidTillMoved}\nAmount given: \u20B9${totalGivenPrincipal}`;
                  })()
                : '';
              const withCarryForward = (value: any) => {
                if (!carryForwardNote) return value;
                return value === '' ? carryForwardNote : `${carryForwardNote}\n${value}`;
              };

              if (loansStartingThisWeek.length > 0) {
                let displayedAmount = 0;
                loansStartingThisWeek.forEach((l) => {
                  const principalAmount = getLoanPrincipalAmount(l as any);
                  displayedAmount += (l.totalPayable || (principalAmount * 1.2));
                  weeklyDisbursed[weekIdx] += getLoanDistributedAmount(l as any);
                });

                const renewalSettlementOffset = weekPayments
                  .filter((payment) => payment.paymentType === "RENEWAL_CLOSURE" || (payment as any).type === "RENEWAL_CLOSURE")
                  .reduce((sum, payment) => sum + money(payment.amountPaid), 0);
                weeklyDisbursed[weekIdx] -= renewalSettlementOffset;

                const newLoanIds = new Set(loansStartingThisWeek.map((loan) => loan.id));

                // All payments made towards the previous/old loan(s) in this week
                // (e.g. cash payment before renewal 700 + renewal closure 1400 = 2100)
                const oldLoanPaidThisWeek = weekPayments
                  .filter((payment) => {
                    if (!isRealCollectionPayment(payment)) return false;
                    if (payment.loanId) {
                      return !newLoanIds.has(payment.loanId);
                    }
                    return payment.paymentType === 'RENEWAL_CLOSURE' || (payment as any).type === 'RENEWAL_CLOSURE';
                  })
                  .reduce((sum, payment) => sum + money(payment.amountPaid), 0);

                // Payments made towards the new loan after renewal / disbursement in this week (e.g. 1000)
                const newLoanPaidThisWeek = weekPayments
                  .filter((payment) => {
                    if (!isRealCollectionPayment(payment)) return false;
                    if (payment.paymentType === 'RENEWAL_CLOSURE' || (payment as any).type === 'RENEWAL_CLOSURE') {
                      return false;
                    }
                    if (payment.loanId) {
                      return newLoanIds.has(payment.loanId);
                    }
                    return true;
                  })
                  .reduce((sum, payment) => sum + money(payment.amountPaid), 0);

                const totalPaidThisWeek = oldLoanPaidThisWeek + newLoanPaidThisWeek;

                if (totalPaidThisWeek > 0) {
                  weeklyCollected[weekIdx] += weekPayments
                    .filter(isCashCollectionPayment)
                    .reduce((sum, payment) => sum + money(payment.amountPaid), 0);
                  row.push(
                    formatLoanDisbursementWeekCell({
                      renewalClosureAmount: oldLoanPaidThisWeek,
                      displayedAmount,
                      regularPaidAmount: newLoanPaidThisWeek,
                      carryForwardNote,
                    })
                  );
                  setStyle(rowIndex, colIndex, orangeStyle);
                } else {
                  row.push(withCarryForward(Math.trunc(displayedAmount)));
                  setStyle(rowIndex, colIndex, orangeStyle);
                }
              } else if (weekPayments.length > 0) {
                const regularPayment = weekPayments
                  .filter((payment) => isRealCollectionPayment(payment))
                  .reduce((sum, payment) => sum + money(payment.amountPaid), 0);

                if (regularPayment > 0) {
                  weeklyCollected[weekIdx] += weekPayments
                    .filter(isCashCollectionPayment)
                    .reduce((sum, payment) => sum + money(payment.amountPaid), 0);
                  row.push(withCarryForward(regularPayment));
                  setStyle(rowIndex, colIndex, standardStyle);
                } else if (weekPayments.some((payment) => payment.paymentType === 'DUE')) {
                  row.push(withCarryForward('Due'));
                  setStyle(rowIndex, colIndex, dueStyle);
                } else {
                  row.push(withCarryForward(''));
                  setStyle(rowIndex, colIndex, standardStyle);
                }
              } else {
                const wasAnyLoanOpen = customerLoans.some((loan) => {
                  const startedBefore = getStartOfDay(loan.startDate) <= endOfWeek;
                  const notClosedBefore =
                    loan.status === 'ACTIVE' ||
                    customerPayments.some(
                      (payment) =>
                        payment.loanId === loan.id &&
                        getEndOfDay(payment.paymentDate) >= startOfWeek
                    );
                  return startedBefore && notClosedBefore;
                });

                if (wasAnyLoanOpen) {
                  row.push(withCarryForward('Due'));
                  setStyle(rowIndex, colIndex, dueStyle);
                } else {
                  row.push(withCarryForward(''));
                  setStyle(rowIndex, colIndex, standardStyle);
                }
              }
            });

            sheetData.push(row);
            });
          });
          });

          sheetData.push([]);
          const collectedRowIndex = sheetData.length;
          sheetData.push(['', '', '', 'TOTAL COLLECTED', ...weeklyCollected]);
          const disbursedRowIndex = sheetData.length;
          sheetData.push([
            '',
            '',
            '',
            'TOTAL DISBURSED',
            ...weeklyDisbursed,
          ]);

          weekDates.forEach((_, index) => {
            const rolloverMovement = getRenewalCashMovement(weeklyDisbursed[index], 0);
            weeklyCollected[index] += rolloverMovement.collected;
            weeklyDisbursed[index] = rolloverMovement.distributed;
          });

          weekDates.forEach((_, index) => {
            setStyle(collectedRowIndex, 4 + index, orangeStyle);
            setStyle(disbursedRowIndex, 4 + index, redTextStyle);
          });
          setStyle(collectedRowIndex, 3, orangeStyle);
          setStyle(disbursedRowIndex, 3, redTextStyle);

          const ws = XLSX.utils.aoa_to_sheet(sheetData);
          cellStyles.forEach((style, cellRef) => {
            if (ws[cellRef]) ws[cellRef].s = style;
          });
          ws['!cols'] = [
            { wch: 10 },
            { wch: 10 },
            { wch: 22 },
            { wch: 35 },
            ...weekDates.map(() => ({ wch: 15 })),
          ];
          ws['!rows'] = sheetData.map((row, index) => {
            if (index === 0) return { hpt: 24 };
            if (index === 1) return { hpt: 25 };
            if (index >= 2 && index < collectedRowIndex - 1) {
              const maxLines = Array.isArray(row)
                ? Math.max(...row.map((cell) => (typeof cell === 'string' ? cell.split('\n').length : 1)), 1)
                : 1;
              return { hpt: Math.max(48, maxLines * 18) };
            }
            return { hpt: 24 };
          });

          XLSX.utils.book_append_sheet(wb, ws, makeSheetName(dayName, shiftName));
        }
      }

      if (wb.SheetNames.length === 0) {
        const ws = XLSX.utils.aoa_to_sheet([['No customer data found for the selected date range.']]);
        XLSX.utils.book_append_sheet(wb, ws, 'No Data');
      }

      const excelBuffer = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
      const filename = `${formatFilenameDate(reportStart)} to ${formatFilenameDate(reportEnd)}.xlsx`;

      // Web-compatible download
      if (Platform.OS === 'web') {
        const blob = new Blob([excelBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
        Alert.alert('Report Generated', `File downloaded as ${filename}`);
      } else {
        const base64 = arrayBufferToBase64(excelBuffer);
        const fileUri = `${FileSystem.cacheDirectory || FileSystem.documentDirectory || ''}${filename}`;
        await FileSystem.writeAsStringAsync(fileUri, base64, { encoding: 'base64' });

        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(fileUri, {
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            dialogTitle: 'Save Weekly Loan Tracker',
          });
          Alert.alert('Report Generated', `File saved as ${filename}`);
        } else {
          Alert.alert('Sharing Unavailable', 'File sharing is not supported on this device.');
        }
      }
    } catch (error: any) {
      Alert.alert('Export Failed', `Unable to create report.\n\n${error?.message ?? 'Unknown error'}`);
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <AnimatedScreen style={styles.root}>
      <View style={[styles.root, { backgroundColor: "#F4F6F9" }]}>
        <SafeAreaView style={styles.safe} edges={['top']}>
          {/* Header */}
          <View style={styles.reportHeader}>
            <Pressable style={styles.reportBackBtn} onPress={() => router.back()} accessibilityLabel="Back">
              <Icon name="arrow-back" size={16} color="#D4AF6A" />
            </Pressable>
            <View style={styles.reportHeroIcon}>
              <Icon name="document-text-outline" size={19} color="#D4AF6A" />
            </View>
            <Text style={styles.reportEyebrow}>REPORTS</Text>
            <Text style={styles.reportTitle}>Collection Desk</Text>
            <Text style={styles.reportSubtitle}>Daily totals, weekly tracker, and custom payment reports</Text>
          </View>

          <ScrollView style={styles.scrollContent} contentContainerStyle={styles.scrollContentContainer}>
            {/* Date Range Card */}
            <View style={styles.dateCard}>
              <Text style={styles.dateCardTitle}>Date Range</Text>
              
              <Text style={styles.dateFieldLabel}>FROM DATE</Text>
              <View style={styles.dateInputWrapper}>
                {Platform.OS === 'web' ? (
                  <input
                    type="date"
                    value={fromDate}
                    onChange={(e) => setFromDate(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '10px 12px',
                      borderRadius: 8,
                      border: '1px solid #E1E6ED',
                      fontSize: 13.5,
                      fontFamily: 'inherit',
                      color: '#12294A',
                      background: '#F9FAFC',
                      boxSizing: 'border-box',
                    }}
                  />
                ) : (
                  <View style={styles.mobileDateInputRow}>
                    <TextInput
                      value={fromDate}
                      onChangeText={setFromDate}
                      placeholder="YYYY-MM-DD"
                      style={styles.mobileDateInput}
                      autoCapitalize="none"
                    />
                    <Pressable 
                      style={styles.mobileDatePickerBtn} 
                      onPress={() => {
                        setTempFromDate(new Date(parseDateInput(fromDate) || Date.now()));
                        setShowFromPicker(true);
                      }}
                    >
                      <Text style={styles.mobileDatePickerBtnText}>📅</Text>
                    </Pressable>
                  </View>
                )}
              </View>
              {parseDateInput(fromDate) && (
                <Text style={styles.dayDisplayItalic}>
                  {formatDateWithDay(parseDateInput(fromDate)!)}
                </Text>
              )}

              <Text style={[styles.dateFieldLabel, { marginTop: 14 }]}>TO DATE</Text>
              <View style={styles.dateInputWrapper}>
                {Platform.OS === 'web' ? (
                  <input
                    type="date"
                    value={toDate}
                    onChange={(e) => setToDate(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '10px 12px',
                      borderRadius: 8,
                      border: '1px solid #E1E6ED',
                      fontSize: 13.5,
                      fontFamily: 'inherit',
                      color: '#12294A',
                      background: '#F9FAFC',
                      boxSizing: 'border-box',
                    }}
                  />
                ) : (
                  <View style={styles.mobileDateInputRow}>
                    <TextInput
                      value={toDate}
                      onChangeText={setToDate}
                      placeholder="YYYY-MM-DD"
                      style={styles.mobileDateInput}
                      autoCapitalize="none"
                    />
                    <Pressable 
                      style={styles.mobileDatePickerBtn} 
                      onPress={() => {
                        setTempToDate(new Date(parseDateInput(toDate) || Date.now()));
                        setShowToPicker(true);
                      }}
                    >
                      <Text style={styles.mobileDatePickerBtnText}>📅</Text>
                    </Pressable>
                  </View>
                )}
              </View>
              {parseDateInput(toDate) && (
                <Text style={styles.dayDisplayItalic}>
                  {formatDateWithDay(parseDateInput(toDate)!)}
                </Text>
              )}
            </View>

            {/* Report Actions Grid */}
            <View style={styles.reportGrid}>
              <Pressable
                style={[styles.gridCard, (!canGenerate || isGenerating) && styles.exportBtnDisabled]}
                onPress={generateReport}
                disabled={!canGenerate || isGenerating}
              >
                <View style={[styles.gridIconBox, { backgroundColor: '#E4F3EA' }]}>
                  <Icon name="cash-outline" size={19} color="#1E7A4C" />
                </View>
                <Text style={styles.gridCardTitle}>{isGenerating ? "Generating..." : "Payment Report"}</Text>
                <Text style={styles.gridCardSub}>View and export payments</Text>
              </Pressable>

              <Pressable style={styles.gridCard} onPress={() => setShowDayReportModal(true)}>
                <View style={[styles.gridIconBox, { backgroundColor: '#D4AF6A22' }]}>
                  <Icon name="sunny-outline" size={19} color="#9A6B1E" />
                </View>
                <Text style={styles.gridCardTitle}>Day Report</Text>
                <Text style={styles.gridCardSub}>Shift collection totals</Text>
              </Pressable>

              <Pressable
                style={[styles.gridCard, isExporting && styles.exportBtnDisabled]}
                onPress={exportWeeklyCollectionReport}
                disabled={isExporting}
              >
                <View style={[styles.gridIconBox, { backgroundColor: '#FCF2E3' }]}>
                  <Icon name="analytics-outline" size={19} color="#9A6B1E" />
                </View>
                <Text style={styles.gridCardTitle}>{isExporting ? "Exporting..." : "Weekly Report"}</Text>
                <Text style={styles.gridCardSub}>Excel tracker format</Text>
              </Pressable>

              <Pressable style={styles.gridCard} onPress={() => setShowTotalsModal(true)}>
                <View style={[styles.gridIconBox, { backgroundColor: '#12294A' }]}>
                  <Icon name="trending-up-outline" size={19} color="#D4AF6A" />
                </View>
                <Text style={styles.gridCardTitle}>View Totals</Text>
                <Text style={styles.gridCardSub}>Collected vs distributed</Text>
              </Pressable>
            </View>
          </ScrollView>
        </SafeAreaView>

      {/* Date Pickers */}
      {showFromPicker && (
        <View style={Platform.OS === "ios" ? styles.pickerContainer : null}>
          <DateTimePicker
            value={tempFromDate}
            mode="date"
            display={Platform.OS === "ios" ? "spinner" : "default"}
            style={Platform.OS === "ios" ? { backgroundColor: colors.white } : null}
            themeVariant="light"
            onChange={(event, selected) => {
              if (selected) {
                setTempFromDate(selected);
                if (Platform.OS === "ios") {
                  setFromDate(formatDateInput(selected.getTime()));
                }
              }
              if (Platform.OS === "ios") {
                if (event.type === "dismissed") {
                  setShowFromPicker(false);
                }
              } else {
                if (selected) {
                  setFromDate(formatDateInput(selected.getTime()));
                }
                setShowFromPicker(false);
              }
            }}
          />
          {Platform.OS === "ios" && (
            <Pressable style={styles.pickerDoneBtn} onPress={() => {
              setFromDate(formatDateInput(tempFromDate.getTime()));
              setShowFromPicker(false);
            }}>
              <Text style={styles.pickerDoneBtnText}>Done</Text>
            </Pressable>
          )}
        </View>
      )}

      {showToPicker && (
        <View style={Platform.OS === "ios" ? styles.pickerContainer : null}>
          <DateTimePicker
            value={tempToDate}
            mode="date"
            display={Platform.OS === "ios" ? "spinner" : "default"}
            style={Platform.OS === "ios" ? { backgroundColor: colors.white } : null}
            themeVariant="light"
            onChange={(event, selected) => {
              if (selected) {
                setTempToDate(selected);
                if (Platform.OS === "ios") {
                  setToDate(formatDateInput(selected.getTime()));
                }
              }
              if (Platform.OS === "ios") {
                if (event.type === "dismissed") {
                  setShowToPicker(false);
                }
              } else {
                if (selected) {
                  setToDate(formatDateInput(selected.getTime()));
                }
                setShowToPicker(false);
              }
            }}
          />
          {Platform.OS === "ios" && (
            <Pressable style={styles.pickerDoneBtn} onPress={() => {
              setToDate(formatDateInput(tempToDate.getTime()));
              setShowToPicker(false);
            }}>
              <Text style={styles.pickerDoneBtnText}>Done</Text>
            </Pressable>
          )}
        </View>
      )}

      {/* Report Results Modal */}
      <Modal visible={showReportModal} animationType="slide" presentationStyle="pageSheet">
        <SafeAreaView style={styles.modalSafe}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>📊 Report Results</Text>
            <Pressable onPress={() => setShowReportModal(false)} style={styles.closeBtn}>
              <Text style={styles.closeBtnText}>✕</Text>
            </Pressable>
          </View>

          <ScrollView style={styles.modalContent}>
            <View style={styles.summarySection}>
              <Text style={styles.summaryTitle}>Summary</Text>
              <View style={styles.summaryGrid}>
                <View style={styles.summaryCard}>
                  <Text style={styles.summaryAmount}>Rs.{reportSummary.totalAmount.toFixed(2)}</Text>
                  <Text style={styles.summaryLabel}>Total Amount</Text>
                </View>
                <View style={styles.summaryCard}>
                  <Text style={styles.summaryNumber}>{reportSummary.totalPayments}</Text>
                  <Text style={styles.summaryLabel}>Total Payments</Text>
                </View>
                <View style={styles.summaryCard}>
                  <Text style={styles.summaryNumber}>{reportSummary.cashPayments}</Text>
                  <Text style={styles.summaryLabel}>Cash</Text>
                </View>
                <View style={styles.summaryCard}>
                  <Text style={styles.summaryNumber}>{reportSummary.phonePayments}</Text>
                  <Text style={styles.summaryLabel}>Phone</Text>
                </View>
              </View>
            </View>

            {reportData.length > 0 && (
              <View style={styles.transactionsSection}>
                <View style={styles.transactionsHeader}>
                  <Text style={styles.transactionsTitle}>Transactions ({reportData.length})</Text>
                  <Pressable onPress={exportToCSV} style={styles.exportBtnSmall}>
                    <Text style={styles.exportBtnSmallText}>Export CSV</Text>
                  </Pressable>
                </View>
                
                <FlatList
                  data={reportData}
                  keyExtractor={(item) => item.id}
                  renderItem={({ item }) => (
                    <View style={styles.transactionItem}>
                      <View style={styles.transactionLeft}>
                        <Text style={styles.transactionDate}>
                          {new Date(item.paymentDate).toLocaleDateString('en-US', { 
                            weekday: 'short', 
                            month: 'short', 
                            day: 'numeric' 
                          })}
                        </Text>
                        <Text style={styles.transactionYear}>
                          {new Date(item.paymentDate).getFullYear()}
                        </Text>
                      </View>
                      <View style={styles.transactionRight}>
                        <Text style={styles.transactionAmount}>Rs.{item.amountPaid.toFixed(2)}</Text>
                        <View style={[
                          styles.transactionBadge,
                          { backgroundColor: item.paymentType === "DUE" ? colors.missedRed : colors.paidGreen }
                        ]}>
                          <Text style={styles.transactionBadgeText}>
                            {item.paymentType === "DUE" ? "DUE" : item.paymentType}
                          </Text>
                        </View>
                        <Text style={styles.transactionMode}>
                          {item.paymentMode === "CASH" ? "Cash" : "Phone"}
                        </Text>
                      </View>
                    </View>
                  )}
                  scrollEnabled={false}
                  ListEmptyComponent={
                    <View style={styles.emptyTransactions}>
                      <Text style={styles.emptyText}>No transactions found</Text>
                    </View>
                  }
                />
              </View>
            )}
          </ScrollView>
        </SafeAreaView>
      </Modal>

      {/* Day Report Modal */}
      <Modal 
        visible={showDayReportModal} 
        transparent 
        animationType="none"
        onRequestClose={() => setShowDayReportModal(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.dayReportSimpleModal}>
            <ScrollView showsVerticalScrollIndicator={false} bounces={false}>
              <Text style={styles.dayReportModalTitle}>Day Report</Text>
              
              {/* Date Selection */}
              <View style={styles.dayReportSection}>
                <Text style={styles.dayReportLabel}>Select Date</Text>
                <View style={styles.dayDateRow}>
                  {Platform.OS === 'web' ? (
                    <input
                      type="date"
                      value={dayReportDate}
                      onChange={(e) => {
                        setDayReportDate(e.target.value);
                        setShowDayReportResult(false);
                      }}
                      style={{
                        flex: 1,
                        padding: 12,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: '#ccc',
                        fontSize: 14,
                        fontFamily: 'inherit',
                        cursor: 'pointer',
                      }}
                    />
                  ) : (
                    <>
                      <TextInput
                        value={dayReportDate}
                        onChangeText={(text) => {
                          setDayReportDate(text);
                          setShowDayReportResult(false);
                        }}
                        placeholder="YYYY-MM-DD"
                        style={styles.dayDateInput}
                        autoCapitalize="none"
                      />
                      <Pressable 
                        style={styles.dayDatePickerBtn} 
                        onPress={() => {
                          setTempDayDate(new Date(parseDateInput(dayReportDate) || Date.now()));
                          setShowDayDatePicker(true);
                        }}
                      >
                        <Text style={styles.dayDatePickerBtnText}>📅</Text>
                      </Pressable>
                    </>
                  )}
                </View>
                {parseDateInput(dayReportDate) && (
                  <View style={styles.selectedDateDisplay}>
                    <Text style={styles.selectedDateDay}>
                      {new Date(parseDateInput(dayReportDate)!).toLocaleDateString('en-US', { weekday: 'long' })}
                    </Text>
                    <Text style={styles.selectedDateFull}>
                      {new Date(parseDateInput(dayReportDate)!).toLocaleDateString('en-US', { 
                        year: 'numeric', 
                        month: 'long', 
                        day: 'numeric' 
                      })}
                    </Text>
                  </View>
                )}
              </View>

              {/* Shift Selection */}
              <View style={styles.dayReportSection}>
                <Text style={styles.dayReportLabel}>Select Shift</Text>
                <View style={styles.shiftSelector}>
                  <Pressable
                    style={[styles.shiftChip, dayReportShift === "Morning" && styles.shiftChipActive]}
                    onPress={() => setDayReportShift("Morning")}
                  >
                    <Text style={[styles.shiftChipText, dayReportShift === "Morning" && styles.shiftChipTextActive]}>
                      Morning
                    </Text>
                  </Pressable>
                  <Pressable
                    style={[styles.shiftChip, dayReportShift === "Evening" && styles.shiftChipActive]}
                    onPress={() => setDayReportShift("Evening")}
                  >
                    <Text style={[styles.shiftChipText, dayReportShift === "Evening" && styles.shiftChipTextActive]}>
                      Evening
                    </Text>
                  </Pressable>
                </View>
              </View>

              {/* Date Picker */}
              {showDayDatePicker && (
                <View style={Platform.OS === "ios" ? styles.pickerContainer : null}>
                  <DateTimePicker
                    value={tempDayDate}
                    mode="date"
                    display={Platform.OS === "ios" ? "spinner" : "default"}
                    style={Platform.OS === "ios" ? { backgroundColor: colors.white } : null}
                    themeVariant="light"
                    onChange={(event, selected) => {
                      if (selected) {
                        setTempDayDate(selected);
                        if (Platform.OS !== "ios") {
                          setDayReportDate(formatDateInput(selected.getTime()));
                          setShowDayDatePicker(false);
                        }
                      }
                    }}
                  />
                  {Platform.OS === "ios" && (
                    <Pressable 
                      style={styles.pickerDoneBtn} 
                      onPress={() => {
                        setDayReportDate(formatDateInput(tempDayDate.getTime()));
                        setShowDayDatePicker(false);
                      }}
                    >
                      <Text style={styles.pickerDoneBtnText}>Done</Text>
                    </Pressable>
                  )}
                </View>
              )}

              {/* Loading Indicator */}
              {dayReportLoading && (
                <View style={styles.dayReportLoading}>
                  <Text style={styles.dayReportLoadingText}>Loading report data...</Text>
                </View>
              )}

              {/* Results - Show inline when generated */}
              {showDayReportResult && !dayReportLoading && (
                <View style={styles.dayReportResults}>
                  <View style={styles.dayReportResultsDivider} />
                  
                  {/* Collection Summary */}
                  <View style={styles.dayReportResultSection}>
                    <Text style={styles.dayReportResultSectionTitle}>COLLECTION SUMMARY</Text>
                    
                    <View style={styles.dayReportResultCard}>
                      <View style={styles.dayReportRow}>
                        <Icon name="cash-outline" size={20} color={colors.white} />
                        <Text style={styles.dayReportResultLabel}>Cash Collection</Text>
                      </View>
                      <Text style={styles.dayReportResultAmount}>Rs.{dayReportData.cashCollection.toFixed(2)}</Text>
                    </View>
                    
                    <View style={styles.dayReportResultCard}>
                      <View style={styles.dayReportRow}>
                        <Icon name="phone-portrait-outline" size={20} color={colors.white} />
                        <Text style={styles.dayReportResultLabel}>PhonePe Collection</Text>
                      </View>
                      <Text style={styles.dayReportResultAmount}>Rs.{dayReportData.phoneCollection.toFixed(2)}</Text>
                    </View>
                    
                    <View style={[styles.dayReportResultCard, styles.dayReportResultTotalCard]}>
                      <View style={styles.dayReportRow}>
                        <Icon name="cash-outline" size={20} color={colors.white} />
                        <Text style={styles.dayReportResultTotalLabel}>Total Cash Collected</Text>
                      </View>
                      <Text style={styles.dayReportResultTotalAmount}>Rs.{dayReportData.totalCollection.toFixed(2)}</Text>
                    </View>
                  </View>

                  {/* Distribution Summary */}
                  <View style={styles.dayReportResultSection}>
                    <Text style={styles.dayReportResultSectionTitle}>DISTRIBUTION SUMMARY</Text>
                    <View style={[styles.dayReportResultCard, styles.dayReportResultDistCard]}>
                      <View style={styles.dayReportRow}>
                        <Icon name="arrow-up-outline" size={20} color={colors.white} />
                        <Text style={styles.dayReportResultLabel}>Total Amount Distributed</Text>
                      </View>
                      <Text style={[styles.dayReportResultAmount, styles.distAmount]}>Rs.{dayReportData.totalDistributed.toFixed(2)}</Text>
                    </View>
                  </View>

                  {/* Payment Count */}
                  <View style={styles.dayReportResultSection}>
                    <Text style={styles.dayReportResultSectionTitle}>TRANSACTION STATS</Text>
                    <View style={styles.dayReportResultCard}>
                      <View style={styles.dayReportRow}>
                        <Text style={styles.dayReportIcon}>📝</Text>
                        <Text style={styles.dayReportResultLabel}>Total Payments Received</Text>
                      </View>
                      <Text style={styles.dayReportResultAmount}>{dayReportData.paymentCount}</Text>
                    </View>
                  </View>
                </View>
              )}

              {/* Action Buttons */}
              <View style={styles.dayReportButtons}>
                <Pressable style={styles.cancelBtn} onPress={() => setShowDayReportModal(false)}>
                  <Text style={styles.cancelBtnText}>Close</Text>
                </Pressable>
                <Pressable 
                  style={[styles.generateDayReportBtn, dayReportLoading && styles.generateDayReportBtnDisabled]} 
                  onPress={generateDayReport}
                  disabled={dayReportLoading}
                >
                  <Text style={styles.generateDayReportBtnText}>
                    {dayReportLoading ? 'Loading...' : showDayReportResult ? 'Refresh' : 'Generate'}
                  </Text>
                </Pressable>
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Totals Modal */}
      <Modal visible={showTotalsModal} animationType="slide" presentationStyle="pageSheet">
        <SafeAreaView style={[styles.modalSafe, styles.totalsModalSafe]}>
          <View style={[styles.modalHeader, styles.totalsModalHeader]}>
            <Text style={[styles.modalTitle, styles.totalsModalTitle]}>📊 Totals Report</Text>
            <Pressable onPress={() => setShowTotalsModal(false)} style={styles.closeBtn}>
              <Text style={styles.closeBtnText}>✕</Text>
            </Pressable>
          </View>

          <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
            <ScrollView style={[styles.modalContent, styles.totalsModalContent]}>
              <View style={styles.totalsDateSection}>
                <Text style={[styles.sectionTitle, styles.totalsSectionTitle]}>Select Date Range</Text>
                
                <View style={styles.totalsDateInputContainer}>
                  <Text style={[styles.dateLabel, styles.totalsDateLabel]}>From Date</Text>
                  {Platform.OS === 'web' ? (
                    <input
                      type="date"
                      value={totalsFromDate}
                      onChange={(e) => setTotalsFromDate(e.target.value)}
                      style={{
                        padding: 8,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: '#ccc',
                        fontSize: 14,
                        fontFamily: 'inherit',
                        cursor: 'pointer',
                      }}
                    />
                  ) : (
                    <Pressable 
                      style={styles.datePickerBtn} 
                      onPress={() => {
                        setTempTotalsFromDate(new Date(parseDateInput(totalsFromDate) || Date.now()));
                        setShowTotalsFromPicker(true);
                      }}
                    >
                      <Text style={styles.datePickerBtnText}>📅</Text>
                    </Pressable>
                  )}
                  {Platform.OS !== 'web' && (
                    <TextInput
                      value={totalsFromDate}
                      onChangeText={setTotalsFromDate}
                      placeholder="YYYY-MM-DD"
                      style={styles.dateInput}
                      autoCapitalize="none"
                    />
                  )}
                </View>

                <View style={styles.totalsDateInputContainer}>
                  <Text style={[styles.dateLabel, styles.totalsDateLabel]}>To Date</Text>
                  {Platform.OS === 'web' ? (
                    <input
                      type="date"
                      value={totalsToDate}
                      onChange={(e) => setTotalsToDate(e.target.value)}
                      style={{
                        padding: 8,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: '#ccc',
                        fontSize: 14,
                        fontFamily: 'inherit',
                        cursor: 'pointer',
                      }}
                    />
                  ) : (
                    <Pressable 
                      style={styles.datePickerBtn} 
                      onPress={() => {
                        setTempTotalsToDate(new Date(parseDateInput(totalsToDate) || Date.now()));
                        setShowTotalsToPicker(true);
                      }}
                    >
                      <Text style={styles.datePickerBtnText}>📅</Text>
                    </Pressable>
                  )}
                  {Platform.OS !== 'web' && (
                    <TextInput
                      value={totalsToDate}
                      onChangeText={setTotalsToDate}
                      placeholder="YYYY-MM-DD"
                      style={styles.dateInput}
                      autoCapitalize="none"
                    />
                  )}
                </View>
              </View>

              <Pressable 
                style={[styles.generateBtn, totalsLoading && styles.generateBtnDisabled]} 
                onPress={generateTotalsReport}
                disabled={totalsLoading}
              >
                <Text style={styles.generateBtnText}>
                  {totalsLoading ? 'Generating...' : 'Generate Totals'}
                </Text>
              </Pressable>

              {/* Totals Results */}
              {totalsData.length > 0 && (
                <View style={styles.totalsResults}>
                  <Text style={styles.resultsTitle}>Totals Report</Text>
                  {totalsData.map((item, index) => (
                    <View key={index} style={[
                      styles.totalsRow,
                      item.day === 'Total' && styles.totalsRowTotal
                    ]}>
                      <Text style={[
                        styles.totalsDayText,
                        item.day === 'Total' && styles.totalsTotalText
                      ]}>
                        {item.day} {item.shift && `${item.shift === 'Morning' ? 'Mrg' : 'Evening'}`}
                      </Text>
                      <View style={styles.totalsAmounts}>
                        <View style={styles.totalsAmountItem}>
                          <Text style={styles.totalsAmountLabel}>Collected:</Text>
                          <Text style={[
                            styles.totalsAmountValue,
                            item.collected > 0 && styles.totalsAmountValuePositive
                          ]}>
                            Rs.{item.collected.toFixed(2)}
                          </Text>
                        </View>
                        <View style={styles.totalsAmountItem}>
                          <Text style={styles.totalsAmountLabel}>Distributed:</Text>
                          <Text style={[
                            styles.totalsAmountValue,
                            item.distributed > 0 && styles.totalsAmountValuePositive
                          ]}>
                            Rs.{item.distributed.toFixed(2)}
                          </Text>
                        </View>
                      </View>
                    </View>
                  ))}
                </View>
              )}
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* Totals Date Pickers */}
      {showTotalsFromPicker && (
        <View style={Platform.OS === "ios" ? styles.pickerContainer : null}>
          <DateTimePicker
            value={tempTotalsFromDate}
            mode="date"
            display={Platform.OS === "ios" ? "spinner" : "default"}
            style={Platform.OS === "ios" ? { backgroundColor: colors.white } : null}
            themeVariant="light"
            onChange={(event, selected) => {
              if (selected) {
                setTempTotalsFromDate(selected);
                if (Platform.OS === "ios") {
                  setTotalsFromDate(formatDateInput(selected.getTime()));
                }
              }
              if (Platform.OS === "ios") {
                if (event.type === "dismissed") {
                  setShowTotalsFromPicker(false);
                }
              } else {
                if (selected) {
                  setTotalsFromDate(formatDateInput(selected.getTime()));
                }
                setShowTotalsFromPicker(false);
              }
            }}
          />
          {Platform.OS === "ios" && (
            <Pressable style={styles.pickerDoneBtn} onPress={() => {
              setTotalsFromDate(formatDateInput(tempTotalsFromDate.getTime()));
              setShowTotalsFromPicker(false);
            }}>
              <Text style={styles.pickerDoneBtnText}>Done</Text>
            </Pressable>
          )}
        </View>
      )}

      {showTotalsToPicker && (
        <View style={Platform.OS === "ios" ? styles.pickerContainer : null}>
          <DateTimePicker
            value={tempTotalsToDate}
            mode="date"
            display={Platform.OS === "ios" ? "spinner" : "default"}
            style={Platform.OS === "ios" ? { backgroundColor: colors.white } : null}
            themeVariant="light"
            onChange={(event, selected) => {
              if (selected) {
                setTempTotalsToDate(selected);
                if (Platform.OS === "ios") {
                  setTotalsToDate(formatDateInput(selected.getTime()));
                }
              }
              if (Platform.OS === "ios") {
                if (event.type === "dismissed") {
                  setShowTotalsToPicker(false);
                }
              } else {
                if (selected) {
                  setTotalsToDate(formatDateInput(selected.getTime()));
                }
                setShowTotalsToPicker(false);
              }
            }}
          />
          {Platform.OS === "ios" && (
            <Pressable style={styles.pickerDoneBtn} onPress={() => {
              setTotalsToDate(formatDateInput(tempTotalsToDate.getTime()));
              setShowTotalsToPicker(false);
            }}>
              <Text style={styles.pickerDoneBtnText}>Done</Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
    </AnimatedScreen>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  safe: { flex: 1 },
  content: { flex: 1, padding: 20 },
  scrollContent: { flex: 1 },
  scrollContentContainer: { paddingHorizontal: 14, paddingBottom: 24, paddingTop: 0, marginTop: -14 },
  header: { display: 'none' },
  
  reportHeader: {
    backgroundColor: '#12294A',
    paddingHorizontal: 20,
    paddingTop: 18,
    paddingBottom: 24,
  },
  reportBackBtn: {
    width: 32,
    height: 32,
    borderRadius: 9,
    backgroundColor: '#1E3A63',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  reportHeroIcon: {
    width: 38,
    height: 38,
    borderRadius: 10,
    backgroundColor: '#1E3A63',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  reportEyebrow: {
    fontSize: 11,
    fontWeight: '600',
    color: '#9FB2C9',
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  reportTitle: {
    fontSize: 24,
    fontWeight: '700',
    color: '#FFFFFF',
    marginBottom: 6,
  },
  reportSubtitle: {
    fontSize: 13,
    color: '#9FB2C9',
  },

  dateCard: {
    backgroundColor: '#FFFFFF',
    borderWidth: 0.5,
    borderColor: '#E1E6ED',
    borderRadius: 12,
    paddingHorizontal: 18,
    paddingVertical: 18,
    marginBottom: 14,
  },
  dateCardTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: '#12294A',
    marginBottom: 14,
  },
  dateFieldLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: '#6B7A8D',
    letterSpacing: 0.3,
    marginBottom: 6,
  },
  dateInputWrapper: {
    marginBottom: 6,
  },
  dayDisplayItalic: {
    fontSize: 11.5,
    color: '#9AA6B2',
    fontStyle: 'italic',
  },
  mobileDateInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  mobileDateInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#E1E6ED',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13.5,
    color: '#12294A',
    backgroundColor: '#F9FAFC',
  },
  mobileDatePickerBtn: {
    padding: 10,
    borderRadius: 8,
    backgroundColor: '#1E3A63',
  },
  mobileDatePickerBtnText: {
    fontSize: 16,
  },

  sectionTitle: { fontSize: 16, fontWeight: '700', color: colors.white, marginBottom: 12 },
  dateLabel: { fontSize: 12, fontWeight: '600', color: colors.white, marginBottom: 6 },
  datePickerBtn: { padding: 10, borderRadius: 8, backgroundColor: '#1E3A63', alignItems: 'center', justifyContent: 'center' },
  datePickerBtnText: { fontSize: 16 },
  dateInput: { borderWidth: 1, borderColor: '#E1E6ED', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 13.5, color: '#12294A', backgroundColor: '#F9FAFC' },

  reportGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  gridCard: {
    flexBasis: '48%',
    flexGrow: 1,
    backgroundColor: '#FFFFFF',
    borderWidth: 0.5,
    borderColor: '#E1E6ED',
    borderRadius: 12,
    padding: 16,
  },
  gridIconBox: {
    width: 36,
    height: 36,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  gridCardTitle: {
    fontSize: 14.5,
    fontWeight: '600',
    color: '#12294A',
    marginBottom: 3,
  },
  gridCardSub: {
    fontSize: 11.5,
    color: '#9AA6B2',
  },

  generateBtn: { 
    backgroundColor: colors.white, 
    borderRadius: 16, 
    padding: 18, 
    alignItems: 'center',
    marginBottom: 30,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 8,
  },
  generateBtnDisabled: { opacity: 0.5 },
  generateBtnText: { 
    color: colors.blue2, 
    fontSize: 18, 
    fontWeight: '700' 
  },
  
  // Clean export button styles
  reportActionsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 18 },
  reportActionCard: { flexGrow: 1, flexBasis: '47%', minWidth: 150, minHeight: 132, backgroundColor: '#ffffff', borderRadius: 18, padding: 14, justifyContent: 'space-between', borderWidth: 1, borderColor: '#e5e7eb', shadowColor: '#0f172a', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.1, shadowRadius: 10, elevation: 3 },
  reportActionIcon: { width: 42, height: 42, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginBottom: 10 },
  reportActionIconBlue: { backgroundColor: '#eaf2ff' },
  reportActionIconGreen: { backgroundColor: '#e8fbf9' },
  reportActionIconOrange: { backgroundColor: '#fff0df' },
  reportActionIconPurple: { backgroundColor: '#ede9fe' },
  reportActionTitle: { color: '#111827', fontSize: 15, fontWeight: '900' },
  reportActionSub: { color: '#6b7280', fontSize: 11, fontWeight: '700', marginTop: 3 },
  exportGrid: { display: 'none' },
  exportBtn: { 
    flex: 1,
    backgroundColor: colors.amber, 
    borderRadius: 16, 
    padding: 16, 
    alignItems: 'center',
    gap: 8,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 8,
  },
  exportBtnDisabled: {
    opacity: 0.5,
  },
  exportIcon: {
    fontSize: 28,
  },
  exportLabel: {
    color: colors.white,
    fontSize: 14,
    fontWeight: '700',
  },
  
  quickStats: { display: 'none' },
  statsTitle: { color: colors.white, fontSize: 18, fontWeight: '600', marginBottom: 16 },
  statsGrid: { flexDirection: 'row', gap: 12 },
  statCard: { 
    flex: 1, 
    backgroundColor: colors.surfaceTint,
    borderRadius: 12, 
    padding: 16, 
    alignItems: 'center' 
  },
  statNumber: { fontSize: 24, fontWeight: '700', color: colors.white, marginBottom: 4 },
  statLabel: { fontSize: 12, color: 'rgba(255,255,255,0.8)', textAlign: 'center' },
  
  actionSection: { display: 'none' },
  totalsBtn: { 
    backgroundColor: colors.white, 
    borderRadius: 16, 
    padding: 18, 
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 8,
  },
  totalsBtnText: { 
    color: colors.blue2, 
    fontSize: 18, 
    fontWeight: '700' 
  },
  
  pickerContainer: { 
    backgroundColor: colors.white, 
    borderRadius: 12, 
    padding: 16, 
    marginBottom: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
  },
  pickerDoneBtn: { backgroundColor: colors.blue2, borderRadius: 8, padding: 12, alignItems: 'center', marginTop: 10 },
  pickerDoneBtnText: { color: colors.white, fontWeight: '600', fontSize: 16 },
  
  modalSafe: { flex: 1, backgroundColor: colors.background },
  totalsModalSafe: { backgroundColor: '#eef4ff' },
  totalsModalHeader: { backgroundColor: colors.blue2, borderBottomColor: '#174a96' },
  totalsModalTitle: { color: colors.white },
  totalsModalContent: { backgroundColor: '#eef4ff' },
  totalsSectionTitle: { color: colors.blue2 },
  totalsDateLabel: { color: colors.blue2 },
  modalHeader: { 
    flexDirection: 'row', 
    justifyContent: 'space-between', 
    alignItems: 'center', 
    paddingHorizontal: 20, 
    paddingTop: 16, 
    paddingBottom: 12,
    backgroundColor: colors.white,
    borderBottomWidth: 1,
    borderBottomColor: '#e0e0e0'
  },
  modalTitle: { fontSize: 24, fontWeight: '700', color: '#333', flex: 1 },
  closeBtn: { width: 32, height: 32, borderRadius: 16, backgroundColor: '#f0f0f0', justifyContent: 'center', alignItems: 'center' },
  closeBtnText: { fontSize: 18, color: '#666', fontWeight: '600' },
  modalContent: { flex: 1, padding: 20 },
  
  // Totals modal styles
  totalsDateSection: { marginBottom: 30 },
  totalsDateInputContainer: { marginBottom: 20 },
  totalsResults: { marginTop: 30 },
  resultsTitle: { fontSize: 20, fontWeight: '700', color: colors.text, marginBottom: 20 },
  totalsRow: { 
    backgroundColor: colors.backgroundSecondary,
    borderRadius: 12, 
    padding: 16, 
    marginBottom: 12,
    borderWidth: 1,
    borderColor: colors.border,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 4,
    elevation: 2,
  },
  totalsRowTotal: {
    backgroundColor: '#e9f2ff',
    borderColor: colors.blue2,
    borderWidth: 2,
  },
  totalsDayText: { 
    fontSize: 16, 
    fontWeight: '700', 
    color: colors.text, 
    marginBottom: 12 
  },
  totalsTotalText: {
    color: colors.blue2,
    fontSize: 18,
  },
  totalsAmounts: { 
    flexDirection: 'row', 
    justifyContent: 'space-between',
    gap: 20,
  },
  totalsAmountItem: {
    flex: 1,
    alignItems: 'center',
  },
  totalsAmountLabel: { 
    fontSize: 12, 
    color: colors.gray, 
    marginBottom: 4 
  },
  totalsAmountValue: { 
    fontSize: 16, 
    fontWeight: '700', 
    color: colors.text 
  },
  totalsAmountValuePositive: { 
    color: '#28a745' 
  },
  
  summarySection: { marginBottom: 24 },
  summaryTitle: { fontSize: 20, fontWeight: '700', color: '#333', marginBottom: 16 },
  summaryGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  summaryCard: { 
    backgroundColor: colors.white, 
    borderRadius: 12, 
    padding: 16, 
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
    minWidth: '45%'
  },
  summaryAmount: { fontSize: 18, fontWeight: '700', color: colors.blue2, marginBottom: 4 },
  summaryNumber: { fontSize: 18, fontWeight: '700', color: '#333', marginBottom: 4 },
  summaryLabel: { fontSize: 12, color: '#666', textAlign: 'center' },
  
  transactionsSection: { marginBottom: 20 },
  transactionsHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 },
  transactionsTitle: { fontSize: 20, fontWeight: '700', color: '#333' },
  exportBtnSmall: { backgroundColor: colors.blue2, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  exportBtnSmallText: { color: colors.white, fontWeight: '600', fontSize: 12 },
  
  transactionItem: { 
    backgroundColor: colors.white, 
    borderRadius: 12, 
    padding: 16, 
    marginBottom: 12,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 2,
    elevation: 2,
  },
  transactionLeft: { alignItems: 'flex-start' },
  transactionDate: { fontSize: 16, fontWeight: '700', color: '#333' },
  transactionYear: { fontSize: 12, color: '#666', marginTop: 2 },
  transactionRight: { alignItems: 'flex-end' },
  transactionAmount: { fontSize: 18, fontWeight: '700', color: '#333', marginBottom: 4 },
  transactionBadge: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  transactionBadgeText: { color: colors.white, fontWeight: '600', fontSize: 10 },
  transactionMode: { fontSize: 16, marginTop: 4 },
  
  emptyTransactions: { alignItems: 'center', paddingVertical: 40 },
  emptyText: { color: '#666', fontSize: 16 },

  // Day Report Button
  dayReportBtn: { 
    backgroundColor: '#4CAF50', 
    borderRadius: 16, 
    padding: 18, 
    alignItems: 'center',
    marginBottom: 30,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 8,
  },
  dayReportBtnText: { 
    color: colors.white, 
    fontSize: 18, 
    fontWeight: '700' 
  },

  // Day Report Modal
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  dayReportSimpleModal: {
    backgroundColor: colors.white,
    borderRadius: 16,
    padding: 24,
    margin: 20,
    width: '100%',
    maxWidth: 380,
    maxHeight: '85%',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 10,
  },
  modalWrap: { 
    flex: 1, 
    backgroundColor: 'rgba(0,0,0,0.5)', 
    justifyContent: 'center', 
    alignItems: 'center',
    padding: 20 
  },
  dayReportModal: {
    backgroundColor: colors.white,
    borderRadius: 20,
    padding: 24,
    width: '100%',
    maxWidth: 400,
    maxHeight: '80%',
  },
  dayReportModalTitle: {
    fontSize: 24,
    fontWeight: '700',
    color: colors.blue2,
    textAlign: 'center',
    marginBottom: 20,
  },
  dayReportSection: {
    marginBottom: 20,
  },
  dayReportLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: '#666',
    marginBottom: 8,
  },
  dayDateRow: {
    flexDirection: 'row',
    gap: 10,
    alignItems: 'center',
  },
  dayDateInput: {
    flex: 1,
    backgroundColor: '#f5f5f5',
    borderRadius: 12,
    padding: 14,
    fontSize: 16,
    borderWidth: 1,
    borderColor: '#e0e0e0',
  },
  dayDatePickerBtn: {
    width: 50,
    height: 50,
    borderRadius: 12,
    backgroundColor: colors.blue2,
    justifyContent: 'center',
    alignItems: 'center',
  },
  dayDatePickerBtnText: {
    fontSize: 20,
    color: colors.white,
  },
  dayDateDisplay: {
    fontSize: 14,
    color: '#666',
    fontStyle: 'italic',
    marginTop: 8,
    textAlign: 'center',
  },
  selectedDateDisplay: {
    backgroundColor: '#E3F2FD',
    borderRadius: 12,
    padding: 12,
    marginTop: 12,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#2196F3',
  },
  selectedDateDay: {
    fontSize: 18,
    fontWeight: '700',
    color: '#2196F3',
  },
  selectedDateFull: {
    fontSize: 14,
    color: '#666',
    marginTop: 4,
  },
  daySelector: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  dayChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: '#f0f0f0',
    borderWidth: 1,
    borderColor: '#e0e0e0',
  },
  dayChipActive: {
    backgroundColor: colors.blue2,
    borderColor: colors.blue2,
  },
  dayChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#666',
  },
  dayChipTextActive: {
    color: colors.white,
  },
  shiftSelector: {
    flexDirection: 'row',
    gap: 12,
  },
  shiftChip: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: '#f0f0f0',
    borderWidth: 1,
    borderColor: '#e0e0e0',
    alignItems: 'center',
  },
  shiftChipActive: {
    backgroundColor: colors.blue2,
    borderColor: colors.blue2,
  },
  shiftChipText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#666',
  },
  shiftChipTextActive: {
    color: colors.white,
  },
  dayReportScroll: {
    maxHeight: '80%',
    width: '100%',
  },
  dayReportLoading: {
    backgroundColor: '#E3F2FD',
    borderRadius: 12,
    padding: 16,
    marginVertical: 16,
    alignItems: 'center',
  },
  dayReportLoadingText: {
    color: colors.blue2,
    fontSize: 14,
    fontWeight: '600',
  },
  dayReportResults: {
    marginTop: 16,
  },
  dayReportResultsDivider: {
    height: 2,
    backgroundColor: '#e0e0e0',
    marginBottom: 16,
  },
  generateDayReportBtnDisabled: {
    opacity: 0.6,
  },
  dayReportButtons: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 20,
  },
  cancelBtn: {
    flex: 1,
    padding: 14,
    borderRadius: 12,
    backgroundColor: '#f0f0f0',
    alignItems: 'center',
  },
  cancelBtnText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#666',
  },
  generateDayReportBtn: {
    flex: 2,
    padding: 14,
    borderRadius: 12,
    backgroundColor: colors.blue2,
    alignItems: 'center',
  },
  generateDayReportBtnText: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.white,
  },

  // Day Report Result Modal
  dayReportResultModal: {
    backgroundColor: colors.white,
    borderRadius: 20,
    padding: 24,
    width: '100%',
    maxWidth: 400,
    maxHeight: '80%',
  },
  dayReportResultTitle: {
    fontSize: 24,
    fontWeight: '700',
    color: colors.blue2,
    textAlign: 'center',
  },
  dayReportResultDate: {
    fontSize: 14,
    color: '#666',
    textAlign: 'center',
    marginBottom: 20,
    marginTop: 4,
  },
  dayReportResultSection: {
    marginBottom: 16,
  },
  dayReportResultSectionTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#666',
    marginBottom: 10,
    textTransform: 'uppercase',
  },
  dayReportResultCard: {
    backgroundColor: '#f8f9fa',
    borderRadius: 12,
    padding: 14,
    marginBottom: 8,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  dayReportResultTotalCard: {
    backgroundColor: colors.blue2,
  },
  dayReportResultDistCard: {
    backgroundColor: '#FFF3E0',
    borderWidth: 1,
    borderColor: '#FF9800',
  },
  dayReportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  dayReportIcon: {
    fontSize: 20,
  },
  dayReportResultLabel: {
    fontSize: 14,
    color: '#666',
    fontWeight: '500',
  },
  dayReportResultAmount: {
    fontSize: 18,
    fontWeight: '700',
    color: '#333',
  },
  distAmount: {
    color: '#FF9800',
  },
  dayReportResultTotalLabel: {
    fontSize: 14,
    color: 'rgba(255,255,255,0.9)',
    fontWeight: '500',
  },
  dayReportResultTotalAmount: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.white,
  },
  dayReportResultStat: {
    fontSize: 14,
    color: '#666',
    textAlign: 'center',
  },
  closeDayReportBtn: {
    backgroundColor: colors.blue2,
    borderRadius: 12,
    padding: 14,
    alignItems: 'center',
    marginTop: 16,
  },
  closeDayReportBtnText: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.white,
  },
});
