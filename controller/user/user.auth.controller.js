import User from '../../model/user.model.js';
import { generateAccessToken, generateRefreshToken, generateOTP, generateResetToken, verifyToken } from '../../utils/jwt.js';
import { sendMail } from '../../config/mailer.js';
import { sendAuthCookies } from '../../utils/sendTokenCookie.js';
import { blockToken, isTokenBlocked } from '../../middleware/tokenBlocklist.js';
import { wrapLayout } from '../../services/emailTemplate.service.js';
import { attributeReferral } from '../../services/referral.service.js';
import { trackUserSignupCompleted } from '../../services/analytics/posthog.service.js';
import {
    authenticateIdentity,
    postgresUserIdentityEnabled,
    publicUser,
    registerIdentity,
    setIdentityPassword,
    startIdentityPasswordReset,
    verifyIdentityPasswordResetOtp,
    completeIdentityPasswordReset,
    findIdentityByTokenId,
    verifyIdentity,
} from '../../services/postgres/userIdentity.repository.js';

// ============================================
// USER REGISTRATION (with OTP verification)
// ============================================

export const register = async (req, res) => {
    try {
        const { email, firstname, lastname, phone, referralCode } = req.body;

        // Validate input
        if (!email) {
            return res.status(400).json({ message: 'Email is required' });
        }

        if (postgresUserIdentityEnabled()) {
            const otp = generateOTP();
            const otpExpires = new Date(Date.now() + 10 * 60 * 1000);
            const result = await registerIdentity({ email, firstname, lastname, phone, otp, otpExpires });
            if (result.conflict) return res.status(400).json({ message: 'Email already registered' });

            let referralStatus = null;
            if (referralCode && result.user?.id) {
                try {
                    const deviceId = req.headers['x-melachow-device-id'] || req.body?.deviceId || null;
                    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || null;
                    referralStatus = await attributeReferral({
                        refereeUserToken: result.user.id,
                        code: referralCode,
                        deviceId,
                        ip,
                        phone,
                        email,
                    });
                } catch {
                    referralStatus = null;
                }
            }

            await sendMail({
                to: email,
                subject: 'Verify Your Email: ' + otp,
                html: wrapLayout('Welcome to MelaChow', `<p class="p">Use the secure code below to verify your email address.</p><div style="font-size:40px;font-weight:900;letter-spacing:12px;text-align:center;margin:32px 0">${otp}</div><p class="p">This code expires in 10 minutes.</p>`, 'Join the Club')
            });
            return res.status(200).json({
                message: 'Verification code sent to your email', email,
                ...(referralStatus ? { referralAttributed: Boolean(referralStatus.attributed), referralMessage: referralStatus.message || null } : {}),
                ...(process.env.NODE_ENV !== 'production' && !process.env.RESEND_API_KEY ? { devOtp: otp } : {})
            });
        }

        // Check if user exists
        const existingUser = await User.findOne({ email });
        if (existingUser && existingUser.isVerified) {
            return res.status(400).json({ message: 'Email already registered' });
        }

        // Generate OTP
        const otp = generateOTP();
        const otpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        if (existingUser) {
            // Update existing unverified user
            existingUser.otp = otp;
            existingUser.otpExpires = otpExpires;
            existingUser.firstname = firstname || existingUser.firstname;
            existingUser.lastname = lastname || existingUser.lastname;
            existingUser.phone = phone || existingUser.phone;
            await existingUser.save();
        } else {
            // Create new user
            await User.create({
                email,
                firstname,
                lastname,
                phone,
                otp,
                otpExpires,
                isVerified: false
            });
        }

        // Send OTP email
        await sendMail({
            to: email,
            subject: 'Verify Your Email: ' + otp,
            html: wrapLayout(
                'Welcome to MelaChow',
                `
                <p class="p">Your journey to delicious meals starts here. Use the secure code below to verify your email address and join our community.</p>
                <div style="background: #F3F4F6; border-radius: 20px; padding: 40px; text-align: center; margin: 32px 0; border: 2px dashed #E5E7EB;">
                    <span style="font-size: 40px; font-weight: 900; letter-spacing: 12px; color: #111827; font-family: 'Courier New', Courier, monospace;">
                        ${otp}
                    </span>
                </div>
                <p class="p" style="font-size: 14px; color: #6B7280; text-align: center;">
                    This code will expire in 10 minutes. If you didn't request this, please ignore this email.
                </p>
                `,
                'Join the Club'
            )
        });

        res.status(200).json({
            message: 'Verification code sent to your email',
            email,
            ...(process.env.NODE_ENV !== 'production' && !process.env.RESEND_API_KEY
                ? { devOtp: otp }
                : {})
        });

    } catch (error) {
        console.error('Registration error:', error);
        res.status(500).json({ message: 'Registration failed', error: error.message });
    }
};

// ============================================
// VERIFY REGISTRATION OTP
// ============================================

export const verifyRegistration = async (req, res) => {
    try {
        const { email, otp } = req.body;

        if (!email || !otp) {
            return res.status(400).json({ message: 'Email and OTP are required' });
        }

        if (postgresUserIdentityEnabled()) {
            const passwordSetupToken = generateResetToken();
            const result = await verifyIdentity({
                email,
                otp,
                setupToken: passwordSetupToken,
                setupExpires: new Date(Date.now() + 30 * 60 * 1000),
            });
            if (result.error === 'not_found') return res.status(404).json({ message: 'User not found' });
            if (result.error === 'invalid_otp') return res.status(400).json({ message: 'Invalid OTP' });
            if (result.error === 'expired_otp') return res.status(400).json({ message: 'OTP expired. Please request a new one.' });
            return res.status(200).json({
                message: 'Account verified successfully. Please set your password.',
                email: result.user.email,
                requiresPassword: !result.user.password,
                ...(!result.user.password ? { passwordSetupToken } : {}),
            });
        }

        // Find user with OTP (need to explicitly select OTP fields)
        const user = await User.findOne({ email }).select('+otp +otpExpires +password +resetPasswordToken +resetPasswordExpires');

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        // Check if OTP matches and not expired
        if (String(user.otp).trim() !== String(otp).trim()) {
            return res.status(400).json({ message: 'Invalid OTP' });
        }

        if (user.otpExpires < Date.now()) {
            return res.status(400).json({ message: 'OTP expired. Please request a new one.' });
        }

        // Mark as verified and issue one-time password setup token
        const passwordSetupToken = !user.password ? generateResetToken() : null;
        user.isVerified = true;
        user.otp = undefined;
        user.otpExpires = undefined;
        if (passwordSetupToken) {
            user.resetPasswordToken = passwordSetupToken;
            user.resetPasswordExpires = new Date(Date.now() + 30 * 60 * 1000);
        }
        await user.save();

        res.status(200).json({
            message: 'Account verified successfully. Please set your password.',
            email: user.email,
            requiresPassword: !user.password,
            ...(passwordSetupToken ? { passwordSetupToken } : {}),
        });

    } catch (error) {
        console.error('Verification error:', error);
        res.status(500).json({ message: 'Verification failed', error: error.message });
    }
};

// ============================================
// SET PASSWORD (after registration)
// ============================================

export const setPassword = async (req, res) => {
    try {
        const { email, password, passwordSetupToken } = req.body;

        if (!email || !password || !passwordSetupToken) {
            return res.status(400).json({ message: 'Email, password, and a valid setup token are required' });
        }

        // Validate password strength
        if (password.length < 8) {
            return res.status(400).json({ message: 'Password must be at least 8 characters' });
        }

        if (postgresUserIdentityEnabled()) {
            const result = await setIdentityPassword({ email, password, setupToken: passwordSetupToken });
            if (result.error === 'not_found') return res.status(404).json({ message: 'Verified user not found' });
            if (result.error === 'already_set') return res.status(400).json({ message: 'Password already set. Use login instead.' });
            if (result.error === 'invalid_setup') return res.status(400).json({ message: 'This password setup session is invalid or expired. Please verify your email or use Forgot Password.' });
            const tokenId = result.user.legacyMongoId || result.user.id;
            const accessToken = generateAccessToken(tokenId, 'user');
            const refreshToken = generateRefreshToken(tokenId, 'user');
            sendAuthCookies(res, accessToken, refreshToken, 'user');
            trackUserSignupCompleted({ userId: tokenId });
            return res.status(200).json({ message: 'Password set successfully', user: publicUser(result.user), accessToken });
        }

        const user = await User.findOne({
            email,
            isVerified: true,
            resetPasswordToken: passwordSetupToken,
            resetPasswordExpires: { $gt: Date.now() },
        }).select('+password +resetPasswordToken +resetPasswordExpires');

        if (!user) {
            return res.status(400).json({ message: 'This password setup session is invalid or expired. Please verify your email or use Forgot Password.' });
        }

        if (user.password) {
            return res.status(400).json({ message: 'Password already set. Use login instead.' });
        }

        // Generate tokens before mutating the user. This prevents a missing or
        // invalid JWT configuration from saving a password and then returning 500.
        const accessToken = generateAccessToken(user._id, 'user');
        const refreshToken = generateRefreshToken(user._id, 'user');

        // Set password (will be hashed by pre-save hook) and consume setup token
        user.password = password;
        user.resetPasswordToken = undefined;
        user.resetPasswordExpires = undefined;
        user.lastLogin = Date.now();
        await user.save();

        // Set HttpOnly cookie
        sendAuthCookies(res, accessToken, refreshToken, 'user');
        trackUserSignupCompleted({ userId: String(user._id) });

        // Return user data (exclude password)
        const userResponse = user.toObject();
        delete userResponse.password;

        res.status(200).json({
            message: 'Password set successfully',
            user: userResponse,
            accessToken
        });

    } catch (error) {
        console.error('Set password error:', error);
        res.status(500).json({ message: 'Failed to set password', error: error.message });
    }
};

// ============================================
// LOGIN (with email + password)
// ============================================

export const loginWithPassword = async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email) {
            return res.status(400).json({ message: 'Email is required' });
        }

        if (postgresUserIdentityEnabled()) {
            if (!password) return res.status(400).json({ message: 'Password is required' });
            const result = await authenticateIdentity({ email, password });
            if (result.error === 'verification_required') return res.status(403).json({ code: 'ACCOUNT_VERIFICATION_REQUIRED', message: 'Verify your email to continue.', requiresVerification: true, email });
            if (result.error === 'inactive') return res.status(401).json({ message: 'Account has been deactivated. Please contact support.' });
            if (result.error === 'locked') return res.status(423).json({ message: 'Account temporarily locked due to multiple failed login attempts.' });
            if (result.error) return res.status(401).json({ message: result.attemptsLeft ? `Invalid email or password. ${result.attemptsLeft} attempts remaining.` : 'Invalid email or password' });
            const tokenId = result.user.legacyMongoId || result.user.id;
            const accessToken = generateAccessToken(tokenId, 'user');
            const refreshToken = generateRefreshToken(tokenId, 'user');
            sendAuthCookies(res, accessToken, refreshToken, 'user');
            return res.status(200).json({ success: true, message: 'Login successful', user: publicUser(result.user), accessToken });
        }

        // Find user with password field (explicitly select it)
        const user = await User.findOne({ email }).select('+password +otp +otpExpires +loginAttempts +lockUntil');

        if (!user) {
            return res.status(401).json({ message: 'Invalid email or password' });
        }

        // Pending registrations cannot receive a session. Reissue an expired or
        // missing registration code, then let the client take the customer to OTP.
        if (!user.isVerified) {
            const otpIsUsable = user.otp && user.otpExpires && user.otpExpires > Date.now();
            if (!otpIsUsable) {
                const otp = generateOTP();
                user.otp = otp;
                user.otpExpires = new Date(Date.now() + 10 * 60 * 1000);
                await user.save();

                await sendMail({
                    to: user.email,
                    subject: 'Verify Your Email: ' + otp,
                    html: wrapLayout(
                        'Verify your MelaChow account',
                        `<p class="p">Use the secure code below to continue creating your account.</p><div style="background: #F3F4F6; border-radius: 20px; padding: 32px; text-align: center; margin: 24px 0;"><span style="font-size: 36px; font-weight: 900; letter-spacing: 10px; color: #111827; font-family: 'Courier New', Courier, monospace;">${otp}</span></div><p class="p" style="font-size: 14px; color: #6B7280; text-align: center;">This code expires in 10 minutes.</p>`,
                        'Verify account'
                    )
                });
            }

            return res.status(403).json({
                code: 'ACCOUNT_VERIFICATION_REQUIRED',
                message: 'Verify your email to continue. We have sent a verification code if your previous code expired.',
                requiresVerification: true,
                email: user.email
            });
        }

        if (!password) {
            return res.status(400).json({ message: 'Password is required for this verified account' });
        }

        // Check if account is active
        if (!user.isActive) {
            return res.status(401).json({ message: 'Account has been deactivated. Please contact support.' });
        }

        // Check if account is locked
        if (user.isLocked()) {
            return res.status(423).json({
                message: 'Account temporarily locked due to multiple failed login attempts. Try again in 15 minutes.'
            });
        }

        // Check if password is set
        if (!user.password) {
            return res.status(400).json({
                message: 'Password not set. Please complete registration.',
                requiresPasswordSetup: true
            });
        }

        // Compare password
        const isPasswordValid = await user.comparePassword(password);

        if (!isPasswordValid) {
            // Increment failed attempts
            await user.incLoginAttempts();

            const attemptsLeft = 5 - (user.loginAttempts + 1);
            if (attemptsLeft > 0) {
                return res.status(401).json({
                    message: `Invalid email or password. ${attemptsLeft} attempts remaining.`
                });
            } else {
                return res.status(423).json({
                    message: 'Account locked due to multiple failed attempts. Try again in 15 minutes.'
                });
            }
        }

        // Reset login attempts on successful login
        await user.resetLoginAttempts();

        // Generate tokens
        const accessToken = generateAccessToken(user._id, 'user');
        const refreshToken = generateRefreshToken(user._id, 'user');

        // Set HttpOnly cookie
        sendAuthCookies(res, accessToken, refreshToken, 'user');

        // Return user data
        const userResponse = user.toObject();
        delete userResponse.password;
        delete userResponse.loginAttempts;
        delete userResponse.lockUntil;

        res.status(200).json({
            success: true,
            message: 'Login successful',
            user: userResponse,
            accessToken
        });

    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ message: 'Login failed', error: error.message });
    }
};

// ============================================
// FORGOT PASSWORD (sends OTP)
// ============================================

export const forgotPasswordNew = async (req, res) => {
    try {
        const { email } = req.body;

        if (!email) {
            return res.status(400).json({ message: 'Email is required' });
        }

        const otp = generateOTP();
        const otpExpires = new Date(Date.now() + 10 * 60 * 1000);
        const result = postgresUserIdentityEnabled() ? await startIdentityPasswordReset({ email, otp, otpExpires }) : null;
        const user = postgresUserIdentityEnabled() ? result?.user : await User.findOne({ email, isVerified: true }).select('+otp +otpExpires');

        if (!user) {
            // Don't reveal if user exists (security)
            return res.status(200).json({
                message: 'If an account exists with this email, a reset code will be sent.'
            });
        }

        // Generate OTP
        if (!postgresUserIdentityEnabled()) { user.otp = otp; user.otpExpires = otpExpires; await user.save(); }

        await sendMail({
            to: email,
            subject: 'Reset Code: ' + otp,
            html: wrapLayout(
                'Password Reset',
                `
                <p class="p">We received a request to reset your password. If you didn't make this request, please secure your account immediately.</p>
                <div style="background: #FFFBEB; border-radius: 20px; padding: 40px; text-align: center; margin: 32px 0; border: 2px dashed #F59E0B;">
                    <span style="font-size: 40px; font-weight: 900; letter-spacing: 12px; color: #B45309; font-family: 'Courier New', Courier, monospace;">
                        ${otp}
                    </span>
                </div>
                <p class="p" style="font-size: 14px; color: #6B7280; text-align: center;">
                    This reset code will expire in 10 minutes. <b>Never share this code with anyone.</b>
                </p>
                `,
                'Reset Request'
            )
        });

        res.status(200).json({
            message: 'Password reset code sent to your email',
            email
        });

    } catch (error) {
        console.error('Forgot password error:', error);
        res.status(500).json({ message: 'Failed to send reset code', error: error.message });
    }
};

// ============================================
// VERIFY RESET CODE
// ============================================

export const verifyResetCode = async (req, res) => {
    try {
        const { email, otp } = req.body;

        if (!email || !otp) {
            return res.status(400).json({ message: 'Email and code are required' });
        }

        if (postgresUserIdentityEnabled()) {
            const resetToken = generateResetToken();
            const result = await verifyIdentityPasswordResetOtp({ email, otp, resetToken, resetPasswordExpires: new Date(Date.now() + 30 * 60 * 1000) });
            if (result.error === 'not_found') return res.status(404).json({ message: 'User not found' });
            if (result.error === 'invalid_otp') return res.status(400).json({ message: 'Invalid reset code' });
            if (result.error === 'expired_otp') return res.status(400).json({ message: 'Reset code expired' });
            return res.status(200).json({ success: true, message: 'Reset code verified', resetToken });
        }
        const user = await User.findOne({ email }).select('+otp +otpExpires +resetPasswordToken +resetPasswordExpires');

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (String(user.otp).trim() !== String(otp).trim()) {
            return res.status(400).json({ message: 'Invalid reset code' });
        }

        if (user.otpExpires < Date.now()) {
            return res.status(400).json({ message: 'Reset code expired' });
        }

        // Generate reset token
        const resetToken = generateResetToken();

        user.resetPasswordToken = resetToken;
        user.resetPasswordExpires = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
        user.otp = undefined;
        user.otpExpires = undefined;
        await user.save();

        res.status(200).json({
            success: true,
            message: 'Reset code verified',
            resetToken
        });

    } catch (error) {
        console.error('Verify reset code error:', error);
        res.status(500).json({ message: 'Verification failed', error: error.message });
    }
};

// ============================================
// RESET PASSWORD
// ============================================

export const resetPasswordNew = async (req, res) => {
    try {
        const { email, resetToken, newPassword } = req.body;

        if (!email || !resetToken || !newPassword) {
            return res.status(400).json({ message: 'Email, reset token, and new password are required' });
        }

        if (newPassword.length < 8) {
            return res.status(400).json({ message: 'Password must be at least 8 characters' });
        }

        if (postgresUserIdentityEnabled()) {
            const result = await completeIdentityPasswordReset({ email, resetToken, password: newPassword });
            if (result.error) return res.status(400).json({ message: 'Invalid or expired reset token' });
            const accessToken = generateAccessToken(result.user.id, 'user');
            const refreshToken = generateRefreshToken(result.user.id, 'user');
            sendAuthCookies(res, accessToken, refreshToken, 'user');
            return res.status(200).json({ success: true, message: 'Password reset successful', user: publicUser(result.user), accessToken });
        }
        const user = await User.findOne({
            email,
            resetPasswordToken: resetToken,
            resetPasswordExpires: { $gt: Date.now() }
        }).select('+resetPasswordToken +resetPasswordExpires +password');

        if (!user) {
            return res.status(400).json({ message: 'Invalid or expired reset token' });
        }

        // Set new password (will be hashed by pre-save hook)
        user.password = newPassword;
        user.resetPasswordToken = undefined;
        user.resetPasswordExpires = undefined;
        user.loginAttempts = 0;
        user.lockUntil = undefined;
        user.lastLogin = Date.now();
        await user.save();

        // Generate new session
        const accessToken = generateAccessToken(user._id, 'user');
        const refreshToken = generateRefreshToken(user._id, 'user');

        // Set HttpOnly cookie
        sendAuthCookies(res, accessToken, refreshToken, 'user');

        const userResponse = user.toObject();
        delete userResponse.password;

        res.status(200).json({
            success: true,
            message: 'Password reset successful',
            user: userResponse,
            accessToken
        });

    } catch (error) {
        console.error('Reset password error:', error);
        res.status(500).json({ message: 'Password reset failed', error: error.message });
    }
};

// ============================================
// REFRESH TOKEN
// ============================================

export const refreshToken = async (req, res) => {
    try {
        const token = req.cookies.refreshToken || req.cookies.token;

        if (!token) {
            return res.status(401).json({ message: 'No refresh token provided' });
        }

        if (await isTokenBlocked(token)) {
            return res.status(401).json({ message: 'Session has been revoked. Please log in again.' });
        }

        // Verify refresh token
        const decoded = verifyToken(token);

        if (decoded.type !== 'refresh' || (decoded.role && decoded.role !== 'user')) {
            return res.status(401).json({ message: 'Invalid token type or role' });
        }

        // Get user
        const user = postgresUserIdentityEnabled()
            ? await findIdentityByTokenId(decoded.id)
            : await User.findById(decoded.id);

        if (!user || !user.isActive || user.suspended || user.banned) {
            return res.status(401).json({ message: 'User not found or inactive' });
        }

        // Rotate refresh token and block the old one
        if (decoded.exp) {
            await blockToken(token, decoded.exp);
        }
        const tokenId = postgresUserIdentityEnabled() ? (user.legacyMongoId || user.id) : user._id;
        const accessToken = generateAccessToken(tokenId, user.role || 'user');
        const nextRefreshToken = generateRefreshToken(tokenId, user.role || 'user');
        sendAuthCookies(res, accessToken, nextRefreshToken, 'user');

        res.status(200).json({
            success: true,
            accessToken
        });

    } catch (error) {
        console.error('Refresh token error:', error);
        res.status(401).json({ message: 'Token refresh failed', error: error.message });
    }
};
