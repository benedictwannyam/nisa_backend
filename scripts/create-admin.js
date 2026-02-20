const dotenv = require('dotenv');
dotenv.config();

const { supabase } = require('../src/supabase');

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return '';
  const next = process.argv[idx + 1];
  if (!next || next.startsWith('--')) return '';
  return next;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

async function run() {
  const positional = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
  const email = getArg('--email') || positional[0] || '';
  const password = getArg('--password') || positional[1] || '';
  const fullName = getArg('--name') || positional.slice(2).join(' ') || '';
  const resetPassword = hasFlag('--reset-password');

  if (!email || !password) {
    console.log('Usage: node scripts/create-admin.js --email admin@school.edu --password "StrongPass123" --name "Admin Name" [--reset-password]');
    console.log('Alt:   node scripts/create-admin.js admin@school.edu "StrongPass123" "Admin Name"');
    process.exit(1);
  }

  let user = null;
  const target = String(email).toLowerCase();
  const perPage = 200;
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages && !user) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) {
      console.error('Error checking existing user:', error.message);
      process.exit(1);
    }
    if (data && Array.isArray(data.users)) {
      user = data.users.find(u => String(u.email || '').toLowerCase() === target) || null;
    }
    const total = Number(data?.total) || 0;
    totalPages = total ? Math.ceil(total / perPage) : page;
    page += 1;
  }

  let created = false;
  if (!user) {
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName, role: 'admin' }
    });
    if (error) {
      console.error('Error creating admin user:', error.message);
      process.exit(1);
    }
    user = data.user;
    created = true;
  } else if (resetPassword) {
    const { error } = await supabase.auth.admin.updateUserById(user.id, { password });
    if (error) {
      console.error('Error resetting password:', error.message);
      process.exit(1);
    }
  }

  const { error: profileError } = await supabase
    .from('profiles')
    .upsert({ id: user.id, full_name: fullName || user.email, role: 'admin' }, { onConflict: 'id' });

  if (profileError) {
    console.error('Error upserting profile:', profileError.message);
    process.exit(1);
  }

  console.log(`${created ? 'Created' : 'Updated'} admin: ${email} (${user.id})`);
}

run().catch(err => {
  console.error('Unexpected error:', err.message || err);
  process.exit(1);
});
